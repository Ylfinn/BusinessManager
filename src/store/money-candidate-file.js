'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const native=require('./backup-native'),backup=require('./business-backup'),files=require('./money-migration-task-files');
const planner=require('./money-migration-file'),engine=require('./money-migration');
const journal=require('../shared/maintenance-journal');
const fail=(message,code='MONEY_MIGRATION_TASK_INVALID')=>{throw Object.assign(new Error(message),{code,status:409});};

function rowWriter(db,table) {
  const columns=native.sqlRows(db,'PRAGMA table_info('+native.quoted(table)+')'),allowed=new Set(columns.map(row=>row.name));
  const primary=columns.filter(row=>row.pk).sort((a,b)=>a.pk-b.pk).map(row=>row.name),prepared=new Map();
  if(!primary.length)fail('金额迁移关系表缺少稳定主键：'+table);
  return (original,converted)=>{
    const fields=Object.keys(converted).filter(key=>allowed.has(key)&&!primary.includes(key));
    const identity=fields.join('|');let statement=prepared.get(identity);
    if(!statement){statement=db.native.prepare('UPDATE '+native.quoted(table)+' SET '+fields.map(key=>native.quoted(key)+'=?').join(',')+' WHERE '+primary.map(key=>native.quoted(key)+' IS ?').join(' AND '));if(prepared.size>=32)prepared.delete(prepared.keys().next().value);prepared.set(identity,statement);}
    const result=statement.run(...fields.map(key=>converted[key]),...primary.map(key=>original[key]));
    if(Number(result.changes)!==1)fail('金额迁移没有找到唯一原始记录：'+table);
  };
}
function* goodsMetadataRows(db,guard) {
  const next=db.native.prepare('SELECT id,payload_json FROM goods WHERE id>? ORDER BY id LIMIT 1');
  let row=db.native.prepare('SELECT id,payload_json FROM goods ORDER BY id LIMIT 1').get();
  // The metadata callback writes to this same native connection. Finish each
  // indexed read before yielding, rather than holding an iterator across a write.
  while(row) {guard();const id=row.id;yield {payload_json:row.payload_json};row=next.get(id);}
}
async function prepareLegacyMoneyCandidateFile(source,options={}) {
  const root=options.candidateDirectory?journal.safePath(path.resolve(options.candidateDirectory)):fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-file-candidate-'));
  if(!fs.statSync(root).isDirectory()||fs.readdirSync(root).length)fail('候选输出目录必须是新的空目录。');
  const sourcePath=journal.safePath(path.resolve(options.sourceDatabasePath||source.sourceDatabasePath||''));
  const sourceHash=options.sourceDatabaseHash||source.sourceDatabaseHash,snapshotPath=journal.safePath(path.resolve(options.sourceSnapshotPath||source.path));
  const snapshotHash=options.sourceSnapshotHash||source.fileSha256;
  const guard=()=>{options.signal?.throwIfAborted();options.assertCurrent?.();},progress=value=>{guard();options.onProgress?.(value);};
  const candidatePath=path.join(root,'candidate.sqlite'),candidateBackupPath=path.join(root,'candidate.json');
  let index,sourceDb,db,plan,ownedIndex=false,resource,captured,control;
  try{
    guard();files.assertNoJournal(sourcePath);
    if(!files.validHash(sourceHash)||(await files.hashFileChecked(sourcePath,{signal:options.signal,onProgress:progress})).fileSha256!==sourceHash)fail('迁移来源物理副本已改变。');
    if(snapshotHash&&(await files.hashFileChecked(snapshotPath,{signal:options.signal,onProgress:progress})).fileSha256!==snapshotHash)fail('迁移来源 JSON 文件已改变。');
    if(options.sourceIndexPath)index=backup.openSnapshotIndex(options.sourceIndexPath,{expectedHash:snapshotHash});
    else {index=await backup.openSnapshotFile(snapshotPath,{workDirectory:root,expectedHash:snapshotHash,onProgress:progress,signal:options.signal});ownedIndex=true;}
    planner.verifyFileSourceFormat(index,guard);
    sourceDb=native.openImmutableDatabase(sourcePath);
    if(require('./money-format').moneyFormatVersion(sourceDb,native.scalar)!==1||native.scalar(sourceDb,'SELECT MAX(version) FROM schema_migrations')!==17)fail('文件金额迁移需要已完成 17 版桥接的金额格式 1 账本。');
    resource=await require('../store').createBackupDataSource({db:sourceDb,iterate:(sql,params)=>sourceDb.iterate(sql,params),arraySource:require('./backup-stream').arraySource,workDirectory:root,signal:options.signal,assertCurrent:guard,onProgress:progress});
    try{await backup.verifySnapshotFile(index,sourceDb,{workDirectory:root,normalizedData:resource.data,onProgress:progress,signal:options.signal});}
    finally{resource.close();resource=null;}
    const sourceFingerprint=index.checksum('');
    if(options.sourceFingerprint&&options.sourceFingerprint!==sourceFingerprint)fail('迁移来源与原核对指纹不一致。');
    if(options.previousReviewPath&&options.previousReviewHash&&(await files.hashFileChecked(options.previousReviewPath,{signal:options.signal,onProgress:progress})).fileSha256!==options.previousReviewHash)fail('币种确认文件已改变。');
    const migrationOptions=options.migrationOptions||Object.fromEntries(Object.keys(options).filter(key=>['currencyResolutions','confirmSingleCurrencyLegacy'].includes(key)).map(key=>[key,options[key]]));
    plan=await planner.createMoneyMigrationFilePlan(index,sourceDb,{reviewPath:path.join(root,'review.sqlite'),previousReviewPath:options.previousReviewPath,
      workDirectory:root,migrationOptions,keepContext:true,signal:options.signal,assertCurrent:guard,onProgress:progress});
    const review={...plan.summary,sourceFingerprint,issues:planner.readMoneyReviewPage(plan.reviewPath).issues,reviewPath:plan.reviewPath,reviewHash:plan.reviewHash};
    if(!plan.summary.canConvert)return {...review,state:'review-required'};
    if(options.confirmationHash&&plan.summary.fingerprint!==options.confirmationHash)fail('币种确认与原核对指纹不一致。');
    await native.copyDatabaseConsistent(sourcePath,candidatePath,{expectedHash:sourceHash,onProgress:progress,signal:options.signal});
    db=native.openNativeDatabase(candidatePath);db.run('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
    require('./money-v2-schema').prepareMoneyV2Schema(db,native.sqlRows);
    const metadata=engine.migrationMetadata();
    for(const table of Object.keys(metadata.sqlFields)){
      if(metadata.derivedTables.includes(table)||!plan.state.tables[table])continue;
      const update=rowWriter(db,table);let position=0;
      for(const row of plan.state.tables[table]){
        guard();update(row,plan.context.convertTableRow(table,row,position++,structuredClone(row),{collectTotals:false}));
        if(position%1000===0)progress({phase:'converting-money-table',table,rows:position});
      }
    }
    if(plan.state.tables.historical_repair){const update=rowWriter(db,'historical_repair');for(const row of plan.state.tables.historical_repair)update(row,plan.context.convertHistoryRow(row));}
    for(const collection of ['inventoryMoves','sampleRecords']){
      const table=metadata.collections[collection],write=db.native.prepare('UPDATE '+native.quoted(table)+' SET payload_json=? WHERE id=?');
      for(const row of plan.data[collection]||[]){guard();const converted=plan.context.convertDataRecord(collection,row);if(converted.amountFormatVersion===2&&Number(write.run(JSON.stringify(converted),row.id).changes)!==1)fail('迁移单据没有找到唯一原始记录：'+table);}
    }
    for(const table of metadata.derivedTables)if(native.scalar(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[table],0))db.run('DELETE FROM '+native.quoted(table));
    require('./money-v2-schema').completeMoneyV2DerivedMetadata(db,(connection,sql,params)=>sql==='SELECT payload_json FROM goods'?goodsMetadataRows(connection,guard):native.sqlRows(connection,sql,params));
    const generation=crypto.randomUUID(),settings={...plan.data.settings,amountFormatVersion:2};
    for(const [key,value]of Object.entries({...index.read('/snapshot/meta'),settings_json:JSON.stringify(settings),amount_format_version:'2',relational_schema_version:'19',ledger_generation:generation,
      money_migration_status:'candidate-review',money_migration_source:plan.summary.sourceChecksum,app_state_snapshot_dirty:'1'}))db.run('INSERT INTO app_meta(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value',{$key:key,$value:String(value)});
    require('./money-projection').rebuildMoneyProjection(db);
    db.run('INSERT INTO '+native.quoted(require('./money-format').schemaVersionWriteTable(db,native.scalar))+'(version) VALUES(19)');
    resource=await require('../store').createBackupDataSource({db,iterate:(sql,params)=>db.iterate(sql,params),arraySource:require('./backup-stream').arraySource,workDirectory:root});
    try{captured=await backup.captureSnapshotFile({db,outputPath:candidateBackupPath,dataSource:resource.data,aiSource:index.toSource('/snapshot/ai'),aiAsOf:index.information.aiAsOf,
      metadata:Object.fromEntries(['app','companyName','companyPhone','companyPhones'].filter(key=>index.has('/'+key)).map(key=>[key,index.read('/'+key)])),validateRows:true,onProgress:progress,signal:options.signal});}
    finally{resource.close();resource=null;}
    require('./money-format').sealLegacyMoneyReader(db,native.scalar);
    control=require('./money-maintenance').installCandidateWriteBarrier(db,native.sqlRows,{taskId:options.migrationTaskId||crypto.randomUUID(),generation,sourceDatabaseHash:sourceHash,
      sourceSnapshotHash:plan.summary.sourceChecksum,sourceRevision:Number(native.scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0)),confirmationHash:plan.summary.fingerprint});
    db.run('COMMIT');
    const candidateIndex=await backup.openSnapshotFile(candidateBackupPath,{workDirectory:root,expectedHash:captured.fileSha256,onProgress:progress,signal:options.signal});
    try{await backup.verifySnapshotFile(candidateIndex,db,{workDirectory:root,onProgress:progress,signal:options.signal});}
    finally{candidateIndex.close({remove:true});}
    db.close();db=null;files.assertNoJournal(sourcePath);
    if((await files.hashFileChecked(sourcePath,{signal:options.signal,onProgress:progress})).fileSha256!==sourceHash)fail('迁移期间来源数据库发生变化。');
    return {...review,state:'candidate-review',taskId:control.taskId,ledgerGeneration:control.generation,sourceDatabaseHash:sourceHash,preservesLocalDatabaseState:true,
      candidatePath,candidateHash:(await files.hashFileChecked(candidatePath,{signal:options.signal,onProgress:progress})).fileSha256,
      candidateBackupPath,candidateBackupChecksum:captured.snapshotChecksum,candidateBackupFileHash:captured.fileSha256,candidateBackupInfo:files.backupInformation(captured),verifiedCounts:captured.counts};
  }catch(error){if(db)try{db.run('ROLLBACK');}catch{}throw error;}
  finally{resource?.close();db?.close();sourceDb?.close();plan?.close();index?.close({remove:ownedIndex});}
}
module.exports={prepareLegacyMoneyCandidateFile};
