const crypto=require('node:crypto');

// Local coordination state: excluded from portable business backups. Only the
// maintenance coordinator may change it; no ordinary mutation maps to this table.
const SCHEMA_SQL=`CREATE TABLE IF NOT EXISTS money_migration_control (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  task_id TEXT NOT NULL UNIQUE,
  stage TEXT NOT NULL CHECK(stage IN ('candidate-review','health-pending','active')),
  source_database_hash TEXT,
  source_origin TEXT NOT NULL DEFAULT 'migration' CHECK(source_origin IN ('migration','new-ledger')),
  source_snapshot_hash TEXT NOT NULL,
  ledger_generation TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision>=0),
  confirmation_hash TEXT NOT NULL,
  activation_nonce TEXT NOT NULL,
  activated_at TEXT,
  CHECK((stage='active')=(activated_at IS NOT NULL))
);`;

function fail(message){throw Object.assign(new Error(message),{code:'MONEY_MAINTENANCE_STATE_INVALID',status:409});}
function hash(value,label){if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value))fail(`${label}无效。`);return value;}
function identifier(value,label){if(typeof value!=='string'||!value.trim()||value.length>200)fail(`${label}无效。`);return value;}
const quoted=name=>'"'+name.replaceAll('"','""')+'"';

function installCandidateWriteBarrier(db,rows,evidence) {
  db.run(SCHEMA_SQL);
  if(rows(db,'SELECT 1 FROM money_migration_control').length)fail('候选库已经登记迁移任务，不能覆盖。');
  const taskId=identifier(evidence.taskId,'迁移任务编号'),generation=identifier(evidence.generation,'账本代次');
  if(!Number.isSafeInteger(evidence.sourceRevision)||evidence.sourceRevision<0)fail('来源版本无效。');
  db.run(`INSERT INTO money_migration_control(singleton,task_id,stage,source_database_hash,source_origin,source_snapshot_hash,
    ledger_generation,source_revision,confirmation_hash,activation_nonce) VALUES(1,$task,'candidate-review',$database,$origin,$snapshot,$generation,$revision,$confirmation,$nonce)`,{
    $task:taskId,$database:evidence.sourceDatabaseHash==null?null:hash(evidence.sourceDatabaseHash,'原库哈希'),
    $origin:evidence.sourceOrigin==='new-ledger'?'new-ledger':'migration',
    $snapshot:hash(evidence.sourceSnapshotHash,'来源快照哈希'),$generation:generation,$revision:evidence.sourceRevision,
    $confirmation:hash(evidence.confirmationHash,'确认指纹'),$nonce:crypto.randomBytes(32).toString('hex')
  });
  // Protect every persisted table, including tables added by later modules.
  // SQLite's internal sequence tables are maintained by their parent writes.
  for(const {name} of rows(db,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'money_migration_control'")) {
    for(const action of ['INSERT','UPDATE','DELETE']) {
      const trigger='money_maintenance_'+crypto.createHash('sha256').update(name+':'+action).digest('hex');
      db.run(`CREATE TRIGGER ${quoted(trigger)} BEFORE ${action} ON ${quoted(name)}
        WHEN COALESCE((SELECT stage FROM money_migration_control WHERE singleton=1),'missing')<>'active'
        BEGIN SELECT RAISE(ABORT,'MONEY_MAINTENANCE_WRITE_BLOCKED'); END`);
    }
  }
  return {taskId,generation,stage:'candidate-review'};
}

function readControl(db,rows) {
  const row=rows(db,'SELECT * FROM money_migration_control WHERE singleton=1')[0];
  if(!row)fail('迁移任务记录缺失，不能开放经营。');
  return row;
}

// Called after the coordinator has verified the installed file against the
// sealed candidate hash while holding the exclusive maintenance lock.
function markHealthPending(db,rows,{taskId,generation}) {
  const row=readControl(db,rows);
  if(row.task_id!==taskId||row.ledger_generation!==generation||!row.source_database_hash)fail('迁移任务、原库证据或账本代次不一致。');
  if(row.stage==='health-pending')return row;
  if(row.stage!=='candidate-review')fail('已启用账本不能退回待健康检查状态。');
  db.run("UPDATE money_migration_control SET stage='health-pending' WHERE singleton=1 AND stage='candidate-review'");
  return readControl(db,rows);
}

// The launcher acknowledgement is resolved by the trusted coordinator, never
// taken from renderer input. Activation and its business audit commit together.
function activateAfterAcknowledgement(db,rows,acknowledgement,writeAudit) {
  if(typeof writeAudit!=='function')fail('启用必须记录审计。');
  db.run('SAVEPOINT money_activation');
  try {
    const row=readControl(db,rows);
    if(row.task_id!==acknowledgement.taskId||row.ledger_generation!==acknowledgement.generation
      ||row.activation_nonce!==acknowledgement.nonce||!row.source_database_hash)fail('启动确认与当前迁移任务不一致。');
    if(row.stage==='active'){db.run('RELEASE money_activation');return {alreadyActive:true};}
    if(row.stage!=='health-pending')fail('尚未完成替换和健康检查。');
    const now=new Date().toISOString();
    db.run("UPDATE money_migration_control SET stage='active',activated_at=$now WHERE singleton=1 AND stage='health-pending'",{$now:now});
    db.run("UPDATE app_meta SET value='active' WHERE key='money_migration_status'");
    const auditResult=writeAudit({taskId:row.task_id,generation:row.ledger_generation,activatedAt:now});
    if(auditResult&&typeof auditResult.then==='function'){Promise.resolve(auditResult).catch(()=>{});fail('启用事务不能等待外部操作。');}
    db.run('RELEASE money_activation');return {alreadyActive:false,activatedAt:now};
  }catch(error){try{db.run('ROLLBACK TO money_activation');db.run('RELEASE money_activation');}catch{}throw error;}
}

module.exports={SCHEMA_SQL,installCandidateWriteBarrier,readControl,markHealthPending,activateAfterAcknowledgement};
