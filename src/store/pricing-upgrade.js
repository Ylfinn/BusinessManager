const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const backup=require('./business-backup');
const {MONEY_V2_TARGET,MONEY_V2_LEGACY_TARGET}=require('../shared/money-contract');
function fail(message){throw Object.assign(new Error(message),{code:'ORDER_PRICING_UPGRADE_INVALID',status:409});}
function isPricingUpgradeSource(value){return value?.schemaVersion===9 && (value?.snapshot?.version===3 || value?.snapshotVersion===3) && value?.amountFormatVersion===2;}
function planPricingUpgrade(source) {
  if(!isPricingUpgradeSource(source)) fail('定价结构升级只接受 18 版金额 V2 的完整备份，不能重复转换金额。');
  const {checksum,...content}=source.snapshot;
  if(backup.checksum(content)!==checksum) fail('原备份校验和不一致，禁止升级。');
  const counts={};
  for(const module of Object.values(source.snapshot.modules || {})) {
    if(backup.checksum(module.tables)!==module.checksum) fail('原备份模块校验失败。');
    for(const [table,rows] of Object.entries(module.tables)) {
      if(!Array.isArray(rows) || rows.length!==module.counts[table]) fail('原备份记录数不一致。');
      counts[table]=rows.length;
    }
  }
  const tables=Object.assign({},...Object.values(source.snapshot.modules).map(module=>module.tables));
  for(const row of tables.sales_order || []) {
    if(Number(row.pricing_version || 1)!==1 || Number(JSON.parse(row.payload_json).pricingVersion || 1)!==1) fail('旧版快照含新版优惠字段，必须使用对应的完整新版备份。');
  }
  return {canConvert:true,runtimeActivationReady:false,sourceChecksum:checksum,counts,issues:[],totals:{},
    sourceAmountFormatVersion:2,sourceSchemaVersion:18,targetSchemaVersion:19,targetDatabaseSchemaVersion:19,
    fingerprint:backup.checksum({source:checksum,target:MONEY_V2_TARGET,kind:'order-pricing-structure'})};
}

// A structure-only candidate is built from an immutable online SQLite backup.
// All original columns, calculation evidence, local credentials and counters
// are compared byte-for-byte before a new maintenance barrier can be installed.
async function preparePricingCandidate(source,options={}) {
  const native=require('./backup-native'),stream=require('./backup-stream');
  const root=options.candidateDirectory ? require('../shared/maintenance-journal').safePath(path.resolve(options.candidateDirectory)) : fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-pricing-candidate-'));
  if(!fs.statSync(root).isDirectory() || fs.readdirSync(root).length)fail('候选输出目录必须是新的空目录。');
  const candidatePath=path.join(root,'candidate.sqlite'),candidateBackupPath=path.join(root,'candidate.json');
  let databasePath=options.sourceDatabasePath,index,db,sourceDb,ownIndex=false,control,captured,plan;
  try {
    if(!databasePath){
      const bytes=options.sourceDatabaseBytes;
      if(!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array))fail('缺少与核对结果一致的原库物理副本。');
      databasePath=path.join(root,'source.sqlite');fs.writeFileSync(databasePath,bytes,{flag:'wx',mode:0o600});
    }
    databasePath=native.assertSealedDatabase(databasePath,options.sourceDatabaseHash);
    let snapshotPath=options.sourceSnapshotPath || (!source?.snapshot && source?.path);
    if(!snapshotPath){snapshotPath=path.join(root,'source.json');await stream.writeCanonicalFile(source,snapshotPath,{signal:options.signal});}
    if(options.sourceIndexPath)index=backup.openSnapshotIndex(options.sourceIndexPath,{expectedHash:options.sourceSnapshotHash || source?.fileSha256});
    else {index=await backup.openSnapshotFile(snapshotPath,{workDirectory:root,expectedHash:options.sourceSnapshotHash || source?.fileSha256,onProgress:options.onProgress,signal:options.signal});ownIndex=true;}
    plan=planPricingUpgradeFile(index);
    if(options.sourceFingerprint && index.checksum('')!==options.sourceFingerprint)fail('迁移来源文件与原始核对指纹不一致。');
    sourceDb=native.openNativeDatabase(databasePath,{readonly:true});
    const format=require('./money-format').assertRuntimeMoneyFormat(sourceDb,native.scalar);
    if(format.amountFormatVersion!==2 || format.schemaVersion!==MONEY_V2_LEGACY_TARGET.databaseSchemaVersion) fail('来源必须为已启用的 18 版金额 V2 账本。');
    await backup.verifySnapshotFile(index,sourceDb,{workDirectory:root,onProgress:options.onProgress,signal:options.signal});
    sourceDb.close();sourceDb=null;
    await native.copyDatabaseConsistent(databasePath,candidatePath,{expectedHash:options.sourceDatabaseHash,onProgress:options.onProgress,signal:options.signal});
    db=native.openNativeDatabase(candidatePath);
    const rows=native.sqlRows,scalar=native.scalar,quoted=native.quoted;
    const ignored=native.nonBusinessSnapshotTables();
    const names=rows(db,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('app_meta','app_state','money_migration_control','money_v2_schema_migrations','sqlite_sequence') AND name NOT LIKE 'sqlite_%'").map(row=>row.name).filter(name=>!ignored.has(name));
    const originals=names.map(name=>native.tableFingerprint(db,name,{onProgress:options.onProgress,signal:options.signal}));
    const sequences=rows(db,'SELECT * FROM sqlite_sequence ORDER BY name');
    db.run('BEGIN IMMEDIATE');
    require('./order-pricing').prepareOrderPricingSchema(db,rows);
    const migrationTable=require('./money-format').schemaVersionWriteTable(db,scalar);
    db.run('INSERT INTO '+quoted(migrationTable)+'(version) VALUES(19)');
    for(const item of originals) {
      const after=native.tableFingerprint(db,item.table,{columns:item.columns,onProgress:options.onProgress,signal:options.signal});
      if(after.count!==item.count || after.checksum!==item.checksum)fail('结构升级改变了原业务或本机记录：'+item.table);
    }
    const nextSequences=rows(db,'SELECT * FROM sqlite_sequence ORDER BY name');
    for(const original of sequences) if(nextSequences.find(row=>row.name===original.name)?.seq!==original.seq) fail('结构升级改变了原业务编号高水位。');
    const generation=crypto.randomUUID(),settings={...index.read('/snapshot/data/settings'),ledgerGeneration:generation,databaseSchemaVersion:19,orderPricingVersion:2};
    const data={...index.toSource('/snapshot/data'),settings};
    for(const [key,value] of Object.entries({relational_schema_version:'19',ledger_generation:generation,settings_json:JSON.stringify(settings),
      money_migration_status:'candidate-review',mobile_ledger_identity:crypto.randomUUID(),app_state_snapshot_dirty:'1'})) {
      db.run('INSERT INTO app_meta(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value',{$key:key,$value:value});
    }
    // Preserve the small legacy API's snapshot for old callers. Large file
    // jobs use candidateBackupPath and leave compatibility state marked dirty.
    if(source?.snapshot?.data && index.information.fileBytes<=32*1024*1024) {
      db.run("UPDATE app_state SET value=$value WHERE key='state'",{$value:JSON.stringify({...source.snapshot.data,settings})});
    }
    // Replace only the copied coordinator state. The original activated
    // control and every original trigger remain intact in the sealed backup.
    for(const row of rows(db,"SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'money_maintenance_%'")) db.run('DROP TRIGGER '+quoted(row.name));
    db.run('DELETE FROM money_migration_control');
    captured=await backup.captureSnapshotFile({db,outputPath:candidateBackupPath,dataSource:data,aiSource:index.toSource('/snapshot/ai'),
      metadata:Object.fromEntries(['app','companyName','companyPhone','companyPhones'].filter(key=>index.has('/'+key)).map(key=>[key,index.read('/'+key)])),
      aiAsOf:index.information.aiAsOf,validateRows:true,onProgress:options.onProgress,signal:options.signal});
    control=require('./money-maintenance').installCandidateWriteBarrier(db,rows,{taskId:options.migrationTaskId || crypto.randomUUID(),generation,
      sourceDatabaseHash:options.sourceDatabaseHash,sourceSnapshotHash:plan.sourceChecksum,sourceRevision:Number(scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0)),confirmationHash:plan.fingerprint});
    db.run('COMMIT');
    if(scalar(db,'PRAGMA quick_check',{},'')!=='ok')fail('定价候选库健康检查失败。');
    const candidateIndex=await backup.openSnapshotFile(candidateBackupPath,{workDirectory:root});
    try {await backup.verifySnapshotFile(candidateIndex,db,{workDirectory:root,onProgress:options.onProgress,signal:options.signal});}
    finally {candidateIndex.close({remove:true});}
    native.assertSealedDatabase(databasePath,options.sourceDatabaseHash);
  }catch(error){if(db)try{db.run('ROLLBACK');}catch{}throw error;}
  finally{sourceDb?.close();db?.close();index?.close({remove:ownIndex});}
  return {...plan,state:'candidate-review',candidatePath,candidateBackupPath,taskId:control.taskId,ledgerGeneration:control.generation,sourceDatabaseHash:options.sourceDatabaseHash,
    preservesLocalDatabaseState:true,candidateHash:native.hashFile(candidatePath),candidateBackupChecksum:captured.snapshotChecksum,
    candidateBackupFileHash:captured.fileSha256,candidateBackupInfo:require('./money-migration-task-files').backupInformation(captured),verifiedCounts:captured.counts};
}
function planPricingUpgradeFile(index){
  const source=index.information;
  if(source.schemaVersion!==9 || source.snapshotVersion!==3 || source.amountFormatVersion!==2)fail('定价结构升级只接受 18 版金额 V2 的完整备份。');
  for(const row of index.iterateArray('/snapshot/modules/business/tables/sales_order')) {
    if(Number(row.pricing_version || 1)!==1 || Number(JSON.parse(row.payload_json).pricingVersion || 1)!==1)fail('旧版快照含新版优惠字段，必须使用对应的完整新版备份。');
  }
  return {canConvert:true,runtimeActivationReady:false,sourceChecksum:source.snapshotChecksum,counts:source.counts,issues:[],totals:{},
    sourceAmountFormatVersion:2,sourceSchemaVersion:18,targetSchemaVersion:19,targetDatabaseSchemaVersion:19,
    fingerprint:backup.checksum({source:source.snapshotChecksum,target:MONEY_V2_TARGET,kind:'order-pricing-structure'})};
}
module.exports={isPricingUpgradeSource,planPricingUpgrade,planPricingUpgradeFile,preparePricingCandidate};
