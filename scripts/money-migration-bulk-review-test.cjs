'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('--native')&&!process.versions.electron){
  const child=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});
  process.exit(child.status??1);
}
const native=require('../src/store/backup-native'),{createMoneyMigrationTasks}=require('../src/store/money-migration-tasks');
const ROWS=2103;
(async()=>{
  let source,semanticSource,semanticObjectSource,sampleId,moveId;
  const fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native:process.argv.includes('--native'),beforeMigration:async store=>{
    await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Bulk review representative',baseSalary:120,commissionRate:0,actor:'admin'});
    const db=native.openNativeDatabase(store.getSqliteStorePath());
    try{
      const original=native.sqlRows(db,'SELECT * FROM sales_rep_salary_history')[0],columns=Object.keys(original);
      const insert=db.native.prepare('INSERT INTO sales_rep_salary_history('+columns.map(native.quoted).join(',')+') VALUES('+columns.map(()=>'?').join(',')+')');
      db.run('BEGIN');
      for(let id=2;id<=ROWS;id++){
        const period=(1800+Math.floor((id-2)/12))+'-'+String((id-2)%12+1).padStart(2,'0');
        const row={...original,id,effective_period:period,payload_json:JSON.stringify({...JSON.parse(original.payload_json),id,effectivePeriod:period})};
        insert.run(...columns.map(column=>row[column]));
      }
      db.run('COMMIT');
    }finally{db.close();}
    source=await store.captureMoneyMigrationSource({fileMode:true});
    const act=(action,payload)=>store.mutateActionInDatabase(action,{...payload,actor:'admin'});
    await act('desktop-customer-save',{name:'Alias review buyer',salesRep:'Bulk review representative'});
    const category=await act('desktop-goods-category-save',{name:'Alias review goods'});
    const goods=await act('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:12,stock:10});
    await act('desktop-sample-save',{customer:'Alias review buyer',salesRep:'Bulk review representative',owner:'admin',items:[{goodsId:goods.id,quantity:1,unitPrice:12}]});
    await act('desktop-inventory-save',{isRestock:true,asDraft:true,owner:'admin',items:[{goodsId:goods.id,quantity:2,unitPrice:12}]});
    const semanticDb=native.openNativeDatabase(store.getSqliteStorePath());
    try{
      sampleId=native.scalar(semanticDb,'SELECT id FROM sample_record');moveId=native.scalar(semanticDb,'SELECT id FROM inventory_move');
      const move=native.sqlRows(semanticDb,'SELECT * FROM inventory_move WHERE id=?',[moveId])[0],child=native.sqlRows(semanticDb,'SELECT * FROM inventory_move_item WHERE move_id=?',[moveId])[0];
      const movePayload=JSON.parse(move.payload_json),childPayload=JSON.parse(child.payload_json);
      movePayload.items[0]={...movePayload.items[0],unitPrice:12,amount:24};
      semanticDb.run('BEGIN');semanticDb.native.prepare('UPDATE inventory_move SET payload_json=? WHERE id=?').run(JSON.stringify(movePayload),moveId);
      semanticDb.native.prepare('UPDATE inventory_move_item SET unit_price=12,amount=24,payload_json=? WHERE id=?').run(JSON.stringify({...childPayload,unitPrice:12,amount:24}),child.id);semanticDb.run('COMMIT');
    }finally{semanticDb.close();}
    semanticSource=await store.captureMoneyMigrationSource({fileMode:true});semanticObjectSource=await store.captureMoneyMigrationSource();
    return {currencyResolutions:{...Object.fromEntries(Array.from({length:ROWS},(_,i)=>['sales_rep_salary_history:'+(i+1),'USD'])),['sample_record:'+sampleId]:'USD',['inventory_move:'+moveId]:'USD'}};
  }});
  const root=path.join(fixture.root,'bulk-review'),assertContext=()=>{},sourceHash=native.hashFile(source.sourceDatabasePath);
  let tasks=createMoneyMigrationTasks(root),task=await tasks.create(source,{actorId:1,assertContext});
  const read=fs.readFileSync;
  fs.readFileSync=function(file,...args){const name=path.basename(String(file));if(/\.sqlite(?:$|[.-])/.test(name)||name==='source.json'||path.resolve(String(file))===path.resolve(source.backup.path))throw Error('Bulk review must remain file/SQLite backed');return read.call(this,file,...args);};
  try{
    assert.equal(task.summary.pendingCurrencyCount,ROWS);assert.equal(task.summary.otherIssueCount,0);
    assert.equal(tasks.read(task.taskId,1,{kind:'conflict'}).issues.length,0);
    assert.equal(tasks.read(task.taskId,1,{kind:'currency',table:'goods'}).filteredTotal,0);
    assert.throws(()=>tasks.read(task.taskId,1,{kind:'invalid'}),/筛选/);
    task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions:{'sales_rep_salary_history:2':'EUR'},assertContext});
    const confirmed=tasks.read(task.taskId,1,{kind:'currency',status:'confirmed'});
    assert.equal(confirmed.filteredTotal,1);assert.equal(confirmed.issues[0].selectedCurrency,'EUR');
    const pending=tasks.read(task.taskId,1000,{kind:'currency',status:'unconfirmed'});
    assert.equal(pending.page,Math.ceil((ROWS-1)/50));assert.equal(pending.filteredTotal,ROWS-1);assert(pending.issues.length<=50);
    assert(Buffer.byteLength(JSON.stringify(pending))<32768);
    assert.throws(()=>tasks.previewBulk(task.taskId,{currencyCode:'ABC'}),/币种/);
    const preview=tasks.previewBulk(task.taskId,{currencyCode:'USD',table:'sales_rep_salary_history'});
    assert.equal(preview.bulkPreview.count,ROWS-1);
    for(const bulk of [{...preview.bulkPreview,confirmed:false},{...preview.bulkPreview,confirmed:true,count:ROWS},{...preview.bulkPreview,confirmed:true,selectionFingerprint:'0'.repeat(64)}]){
      await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,bulk,assertContext}),/确认|范围/);
      assert.equal(tasks.read(task.taskId).taskRevision,task.taskRevision);
    }
    await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision+1,bulk:{...preview.bulkPreview,confirmed:true},assertContext}),/变化/);
    const canceled=new AbortController();await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,bulk:{...preview.bulkPreview,confirmed:true},assertContext,signal:canceled.signal,onProgress(){canceled.abort();}}),error=>error.name==='AbortError'||error.code==='ABORT_ERR');
    assert.equal(tasks.read(task.taskId).taskRevision,task.taskRevision);
    await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,bulk:{...preview.bulkPreview,confirmed:true},assertContext,publish(){throw Error('publish refused');}}),/publish refused/);
    assert.equal(tasks.read(task.taskId).summary.confirmedCount,1);
    task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,bulk:{...preview.bulkPreview,confirmed:true},assertContext});
    assert(task.canConvert);assert.equal(task.summary.pendingCurrencyCount,0);assert.equal(task.summary.confirmedCount,ROWS);
    assert.equal(tasks.read(task.taskId,1,{kind:'currency',status:'unconfirmed'}).issues.length,0);
    assert.equal(tasks.read(task.taskId,1,{kind:'currency',status:'confirmed'}).filteredTotal,ROWS);
    const manifest=JSON.parse(read(path.join(root,task.taskId,'manifest.json'),'utf8'));
    assert.equal(manifest.currencyResolutionEvidence.inlineComplete,false);assert.equal(manifest.lastBulkConfirmation.count,ROWS-1);
    let choices=require('../src/store/money-migration-file').readCurrencyResolutions(path.join(root,task.taskId,manifest.reviewFile),ROWS+1);
    assert.equal(choices.values['sales_rep_salary_history:2'],'EUR','Bulk must preserve an explicitly reviewed exception');
    // A saved task may contain diagnostics produced by an older compatible
    // program. Seal an isolated old-style review, then ensure recheck refreshes
    // diagnostics from the unchanged source rather than retaining stale flags.
    const manifestPath=path.join(root,task.taskId,'manifest.json'),oldManifest=JSON.parse(read(manifestPath,'utf8'));
    const reviewFile=path.join(root,task.taskId,oldManifest.reviewFile),oldReview=native.openNativeDatabase(reviewFile);
    try{
      const stored=JSON.parse(native.scalar(oldReview,'SELECT value_json FROM migration_plan WHERE singleton=1'));
      stored.canConvert=false;stored.issueCount=1;stored.otherIssueCount=1;stored.fingerprint='f'.repeat(64);
      oldReview.native.prepare('INSERT INTO migration_issue(sequence,code,other_position,detail_json) VALUES(?,?,?,?)').run(0,'LEGACY_COMPATIBILITY_DIAGNOSTIC',0,JSON.stringify({code:'LEGACY_COMPATIBILITY_DIAGNOSTIC',location:'legacy.snapshot'}));
      oldReview.native.prepare('UPDATE migration_plan SET value_json=? WHERE singleton=1').run(JSON.stringify(stored));oldManifest.review=stored;
    }finally{oldReview.close();}
    oldManifest.reviewFileHash=native.hashFile(reviewFile);oldManifest.reviewFileStamp=require('../src/store/money-migration-task-files').fileStamp(reviewFile);
    oldManifest.currencyResolutionEvidence.sha256=oldManifest.reviewFileHash;
    require('../src/update-compatibility').writeJsonAtomic(manifestPath,oldManifest);
    assert.equal(tasks.read(task.taskId,1,{kind:'conflict'}).summary.otherIssueCount,1);
    const priorRevision=task.taskRevision;
    task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,recheck:true,assertContext});
    assert.equal(task.taskRevision,priorRevision+1);assert.equal(task.summary.confirmedCount,ROWS);assert.equal(task.summary.otherIssueCount,0);assert(task.canConvert);
    tasks=createMoneyMigrationTasks(root);assert.equal(tasks.read(task.taskId).summary.confirmedCount,ROWS);
    assert.equal(tasks.read(task.taskId,1,{kind:'currency',status:'confirmed'}).issues.find(issue=>issue.id==='2')?.selectedCurrency,'EUR');
    for(const reconcile of [{confirmed:false,reason:'核对兼容快照',reviewFingerprint:task.reviewFingerprint,sourceChecksum:task.sourceChecksum},{confirmed:true,reason:'',reviewFingerprint:task.reviewFingerprint,sourceChecksum:task.sourceChecksum},{confirmed:true,reason:'核对兼容快照',reviewFingerprint:'0'.repeat(64),sourceChecksum:task.sourceChecksum}]){
      await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,reconcile,assertContext}),/重新核对/);
    }
    assert.equal(native.hashFile(source.sourceDatabasePath),sourceHash);
    for(const semantic of [semanticSource,semanticObjectSource]){
      if(semantic.backup.kind!=='business-backup-file')fs.readFileSync=read; // Persisted V1 object-mode tasks intentionally retain their established small-image loader.
      let aliasTask=await tasks.create(semantic,{actorId:1,assertContext});
      aliasTask=await tasks.saveResolutions(aliasTask.taskId,{taskRevision:aliasTask.taskRevision,resolutions:{['sampleRecords:'+sampleId]:'EUR'},assertContext});
      assert.equal(tasks.read(aliasTask.taskId,1,{kind:'currency',status:'unconfirmed',table:'sample_record'}).filteredTotal,0);
      assert.equal(tasks.read(aliasTask.taskId,1,{kind:'currency',status:'unconfirmed',table:'sample_record_item'}).filteredTotal,0,'Parent confirmation must remove inferred child currencies from pending');
      assert.equal(tasks.previewBulk(aliasTask.taskId,{currencyCode:'USD',table:'sampleRecords'}).bulkPreview.count,0,'A collection alias must not re-confirm the parent');
      assert.equal(tasks.previewBulk(aliasTask.taskId,{currencyCode:'USD',table:'sample_record_item'}).bulkPreview.count,0,'Bulk must not override an inferred child currency');
      if(semantic.backup.kind==='business-backup-file'){
        const childReview=tasks.read(aliasTask.taskId,1,{kind:'currency',status:'confirmed',table:'sample_record_item'});
        assert.equal(childReview.issues.length,1);assert.equal(childReview.issues[0].selectedCurrency,'EUR');assert.equal(childReview.issues[0].resolutionStatus,'inherited');
      }
      const all=tasks.previewBulk(aliasTask.taskId,{currencyCode:'USD'});
      aliasTask=await tasks.saveResolutions(aliasTask.taskId,{taskRevision:aliasTask.taskRevision,bulk:{...all.bulkPreview,confirmed:true},assertContext});
      assert(aliasTask.canConvert);assert.equal(aliasTask.summary.pendingCurrencyCount,0);
      const aliasDir=path.join(root,aliasTask.taskId),aliasManifest=JSON.parse(read(path.join(aliasDir,'manifest.json'),'utf8'));
      const values=aliasManifest.version===2?require('../src/store/money-migration-file').readCurrencyResolutions(path.join(aliasDir,aliasManifest.reviewFile),ROWS+100).values:aliasManifest.currencyResolutions;
      assert.equal(values['sample_record:'+sampleId],'EUR');assert.equal(values['sampleRecords:'+sampleId],undefined);assert(!Object.keys(values).some(key=>key.startsWith('sample_record_item:')),'Inferred children must not acquire independent bulk choices');
      const planned=require('../src/store/money-migration').planMoneyMigration(semanticObjectSource.backup,{currencyResolutions:values});
      assert(planned.canConvert,JSON.stringify(planned.issues));assert.equal(planned.proposedBackup.snapshot.data.sampleRecords[0].currencyCode,'EUR');
      await assert.rejects(tasks.saveResolutions(aliasTask.taskId,{taskRevision:aliasTask.taskRevision,resolutions:{['sample_record:'+sampleId]:'USD',['sampleRecords:'+sampleId]:'EUR'},assertContext}),/别名确认冲突/);
      assert.equal(tasks.read(aliasTask.taskId).taskRevision,aliasTask.taskRevision);
      if(aliasManifest.version===2){
        const conflicting=path.join(fixture.root,'conflicting-alias-review.sqlite');fs.copyFileSync(path.join(aliasDir,aliasManifest.reviewFile),conflicting);
        const conflict=native.openNativeDatabase(conflicting);try{conflict.native.prepare('INSERT INTO migration_choice(key,value_json) VALUES(?,?)').run('sampleRecords:'+sampleId,JSON.stringify('USD'));}finally{conflict.close();}
        assert.throws(()=>require('../src/store/money-migration-file').readMoneyReviewPage(conflicting,path.join(aliasDir,aliasManifest.baselineReviewFile)),/别名互相冲突/);
      }
      let inventoryTask=await tasks.create(semantic,{actorId:1,assertContext});
      inventoryTask=await tasks.saveResolutions(inventoryTask.taskId,{taskRevision:inventoryTask.taskRevision,resolutions:{['inventoryMoves:'+moveId]:'EUR'},assertContext});
      assert.equal(tasks.previewBulk(inventoryTask.taskId,{currencyCode:'USD',table:'inventory_move'}).bulkPreview.count,0);
      assert.equal(tasks.previewBulk(inventoryTask.taskId,{currencyCode:'USD',table:'inventory_move_item'}).bulkPreview.count,0);
      const sampleOnly=tasks.previewBulk(inventoryTask.taskId,{currencyCode:'USD',table:'sampleRecords'});assert.equal(sampleOnly.bulkPreview.count,1,'A grouped alias selection must contain the document once');
      inventoryTask=await tasks.saveResolutions(inventoryTask.taskId,{taskRevision:inventoryTask.taskRevision,bulk:{...sampleOnly.bulkPreview,confirmed:true},assertContext});
      assert.equal(tasks.read(inventoryTask.taskId,1,{kind:'currency',status:'unconfirmed',table:'sample_record_item'}).filteredTotal,0);
      const remainder=tasks.previewBulk(inventoryTask.taskId,{currencyCode:'USD'});
      inventoryTask=await tasks.saveResolutions(inventoryTask.taskId,{taskRevision:inventoryTask.taskRevision,bulk:{...remainder.bulkPreview,confirmed:true},assertContext});assert(inventoryTask.canConvert);
      const inventoryManifest=JSON.parse(read(path.join(root,inventoryTask.taskId,'manifest.json'),'utf8'));
      const inventoryChoices=inventoryManifest.version===2?require('../src/store/money-migration-file').readCurrencyResolutions(path.join(root,inventoryTask.taskId,inventoryManifest.reviewFile),ROWS+100).values:inventoryManifest.currencyResolutions;
      assert.equal(inventoryChoices['inventory_move:'+moveId],'EUR');assert.equal(inventoryChoices['inventoryMoves:'+moveId],undefined);assert(!Object.keys(inventoryChoices).some(key=>key.startsWith('inventory_move_item:')));
      const inventoryPlan=require('../src/store/money-migration').planMoneyMigration(semanticObjectSource.backup,{currencyResolutions:inventoryChoices});
      assert(inventoryPlan.canConvert);assert.equal(inventoryPlan.proposedBackup.snapshot.data.inventoryMoves[0].currencyCode,'EUR');
    }
  }finally{fs.readFileSync=read;}
  console.log('MONEY_MIGRATION_BULK_REVIEW_PASS',ROWS,'cross-page, exceptions, filters, freshness, cancellation, rollback, recheck, semantic aliases and parent/child inheritance in file/object modes');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
