const crypto=require('node:crypto');
const { MONEY_V2_TARGET } = require('../shared/money-contract');
// Runs only inside the first seed transaction, before any business is exposed.
function initializeNewMoneyLedger(db,rows,scalar,state,ai,{schemaVersion=MONEY_V2_TARGET.databaseSchemaVersion}={}){
  for(const table of ['sales_order','order_payment','return_order','customer','goods','sales_representative','finance_transaction']){
    if(Number(scalar(db,`SELECT COUNT(*) FROM ${table}`,{},0))!==0)throw Error('新账本初始化不能处理已有业务记录。');
  }
  const backup=require('./business-backup'),tables=require('./table-inventory.json');
  const source=backup.captureSnapshot(db,rows,tables,state,ai);
  const plan=require('./money-migration').planMoneyMigration(source,{confirmSingleCurrencyLegacy:true});
  if(!plan.canConvert)throw Object.assign(new Error('新账本基础配置金额无法确定。'),{code:'MONEY_NEW_LEDGER_INVALID',details:plan.issues});
  const schema=require('./money-v2-schema');schema.prepareMoneyV2Schema(db,rows,{schemaVersion});
  const converted=plan.proposedBackup.snapshot,records=Object.assign({},...Object.values(converted.modules).map(module=>module.tables));
  for(const table of converted.migration.derivedTablesToRebuild)records[table]=[];
  backup.restoreSnapshotTables(db,rows,records);schema.completeMoneyV2DerivedMetadata(db,rows);
  const generation=crypto.randomUUID(),taskId=crypto.randomUUID();
  converted.data.settings={...converted.data.settings,amountFormatVersion:2,ledgerGeneration:generation,commissionSetup:{status:'pending'}};
  for(const [key,value] of Object.entries({amount_format_version:'2',relational_schema_version:String(schemaVersion),ledger_generation:generation,
    money_migration_status:'candidate-review',settings_json:JSON.stringify(converted.data.settings)}))db.run('INSERT INTO app_meta(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value',{$key:key,$value:value});
  require('./money-projection').rebuildMoneyProjection(db);
  db.run('INSERT INTO schema_migrations(version) VALUES($version)', { $version: schemaVersion });
  db.run("UPDATE app_state SET value=$value WHERE key='state'",{$value:JSON.stringify(converted.data)});
  require('./money-format').sealLegacyMoneyReader(db,scalar);
  const maintenance=require('./money-maintenance');
  maintenance.installCandidateWriteBarrier(db,rows,{taskId,generation,sourceOrigin:'new-ledger',sourceDatabaseHash:source.snapshot.checksum,
    sourceSnapshotHash:source.snapshot.checksum,sourceRevision:Number(scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0)),confirmationHash:plan.fingerprint});
  maintenance.markHealthPending(db,rows,{taskId,generation});
  if(rows(db,'PRAGMA foreign_key_check').length||scalar(db,'PRAGMA quick_check',{},'')!=='ok')throw Error('新账本健康检查失败。');
  const control=maintenance.readControl(db,rows);
  maintenance.activateAfterAcknowledgement(db,rows,{taskId,generation,nonce:control.activation_nonce},()=>{
    const id=Number(scalar(db,'SELECT COALESCE(MAX(id),0)+1 FROM audit_log',{},1)),now=new Date().toISOString();
    const audit={id,createdAt:now,actor:'system',action:'建立金额V2新账本',entityType:'settings',entityId:0,entityNo:taskId,summary:'建立空白账本，待完成公司及佣金配置',detail:{sourceOrigin:'new-ledger',amountFormatVersion:2}};
    db.run("INSERT INTO audit_log(id,created_at,actor,action,entity_type,entity_id,entity_no,summary,payload_json) VALUES($id,$now,'system',$action,'settings',0,$task,$summary,$payload)",{$id:id,$now:now,$action:audit.action,$task:taskId,$summary:audit.summary,$payload:JSON.stringify(audit)});
  });
  for(const key of Object.keys(state))delete state[key];Object.assign(state,converted.data);
}
module.exports={initializeNewMoneyLedger};
