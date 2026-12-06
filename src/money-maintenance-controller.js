const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {verifyPasswordAsync,hashPassword}=require('./shared/mobile-order');
const {acquireDatabaseLease,ownsExclusiveLease}=require('./store/database-maintenance-lease');
const dummy=hashPassword('money-maintenance-invalid-login');
function fail(message,code='MONEY_MAINTENANCE_AUTH_REQUIRED'){throw Object.assign(new Error(message),{code,status:403});}
function queryIdentity(file,username){
  const hasWal=fs.existsSync(file+'-wal')&&fs.statSync(file+'-wal').size>0;
  // The exclusive maintenance lease makes the checkpointed image immutable
  // during each synchronous read. Do not create WAL/SHM merely to authenticate.
  const db=new DatabaseSync(hasWal?file:require('node:url').pathToFileURL(file).href+'?immutable=1',{readOnly:true});
  const one=(sql,values=[])=>db.prepare(sql).get(...values);
  try{
    const row=one('SELECT * FROM app_user WHERE username=?',[username]);
    if(!row)return null;const payload=JSON.parse(row.payload_json||'{}');
    const admin=Number(one("SELECT value FROM app_meta WHERE key='system_admin_role_id'")?.value);
    const disabled=['停用','禁用','disabled','inactive','停用中'].includes(String(row.status||payload.status||'').toLowerCase())||payload.disabled===true;
    return {id:row.id,username:row.username,password:payload.password,roleId:row.role_id,admin:row.role_id===admin&&!disabled,
      fingerprint:crypto.createHash('sha256').update(JSON.stringify([row.id,row.username,row.role_id,admin,row.status,payload.password,payload.disabled])).digest('hex'),
      companyName:one("SELECT value FROM system_config WHERE code='company_name'")?.value||'公司名称未设置'};
  }finally{db.close();}
}

async function createMoneyMaintenanceController({tasksRoot,databasePath,taskId,store,acknowledge,checkLauncher,clock=()=>Date.now()}){
  const task=await require('./store/money-migration-tasks').createMoneyMigrationTasks(tasksRoot).maintenanceTask(taskId);
  const contract=store.runtimeDataContract;
  if(!contract || (task.candidate.targetSchemaVersion || 18)>contract.schemaVersion || !contract.readableAmountFormats.includes(2)) fail('请先安装能读取目标结构的程序，再提交账本迁移。','MONEY_TARGET_PROGRAM_REQUIRED');
  const lease=acquireDatabaseLease(databasePath,{exclusive:true});
  let session=null,operatingSession=null,sessionEpoch=0,closed=false,busy=false,cancelled=false,failed=0,blockedUntil=0;
  const expired=value=>!value||clock()-value.lastSeen>30*60*1000||clock()-value.started>8*60*60*1000;
  function assertOperatingSession(){if(operatingSession&&(session!==operatingSession||expired(operatingSession)))fail('操作期间登录会话已变化或过期，请重新登录。');}
  let service;
  try{service=require('./store/money-replacement').createMoneyReplacement({databasePath,taskDirectory:task.directory,taskId,
    maxSchemaVersion:contract.schemaVersion,assertQuiescent:()=>{assertOperatingSession();return !closed&&ownsExclusiveLease(lease,databasePath);},captureCurrent:async()=>{
      const files=require('./store/money-migration-task-files');
      const fileFence=task.record.version===2?files.fileStamp(databasePath):null;
      const source=await store.captureMoneyMigrationSource({maintenanceLease:lease,fileMode:task.record.version===2});
      try{return {sourceDatabaseHash:source.sourceDatabaseHash,sourceRevision:source.sourceRevision,sourceSchemaVersion:source.sourceSchemaVersion,ledgerGeneration:source.ledgerGeneration};}
      finally{
        if(source.backup?.workDirectory)store.disposeBusinessBackupWork?.(source.backup);
        if(fileFence){
          assertOperatingSession();
          files.assertStamp(databasePath,fileFence,'维护来源在捕获期间发生变化。');
          files.assertNoJournal(databasePath);
          // Closed readonly WAL captures may leave an empty WAL and its SHM.
          // Never checkpoint a newly committed write into the old candidate.
          const checkpoint=await store.checkpointDatabaseForShutdown({maintenanceLease:lease});
          if(!checkpoint.ok)fail('数据库复核后未完成安全落盘，请重新核对。','MONEY_MIGRATION_CHECKPOINT_FAILED');
          files.assertStamp(databasePath,fileFence,'维护来源在捕获落盘期间发生变化。');
        }
      }
    }});}
  catch(error){lease.close();throw error;}
  const identity=username=>queryIdentity(service.authenticationDatabasePath(),username);
  function auth(){
    if(operatingSession&&session!==operatingSession)fail('操作期间登录会话已变化。');
    if(closed||expired(session))fail('请重新登录管理员账号。');
    const current=identity(session.username);
    if(!current?.admin||current.fingerprint!==session.fingerprint){session=null;fail('管理员身份或权限已变化，请重新登录。');}
    session.lastSeen=clock();return current;
  }
  async function exclusive(action){if(busy)fail('维护操作正在进行，请稍候。','MONEY_MAINTENANCE_BUSY');busy=true;operatingSession=session;try{return await action();}finally{busy=false;operatingSession=null;}}
  async function status(){
    const user=auth();
    const state=cancelled?{stage:'cancelled',canRestore:false}:service.hasEvidence()?await service.inspect():{stage:'candidate-ready',canRestore:true};
    auth();return {...state,taskId,companyName:user.companyName,authenticated:true,username:user.username};
  }
  return {
    async login({username,password}={}){
      const epoch=++sessionEpoch;
      if(closed||clock()<blockedUntil)fail('登录尝试过多，请稍后重试。');
      const current=identity(String(username||'').trim()),valid=await verifyPasswordAsync(String(password||''),current?.password||dummy);
      if(epoch!==sessionEpoch||closed)fail('登录请求已失效。');
      if(!valid||!current?.admin){failed++;if(failed>=5){blockedUntil=clock()+5*60*1000;failed=0;}fail('账号、密码不正确或不具备管理员权限。');}
      const latest=identity(current.username);if(!latest?.admin||latest.fingerprint!==current.fingerprint)fail('登录期间账号已变化。');
      failed=0;session={username:current.username,fingerprint:current.fingerprint,started:clock(),lastSeen:clock()};return status();
    },
    logout(){sessionEpoch++;session=null;},status,
    install(){return exclusive(async()=>{
      if(cancelled)fail('本次维护已取消，请返回软件。');
      auth();await checkLauncher();auth();
      if(!service.hasEvidence()){
        const checkpoint=await store.checkpointDatabaseForShutdown({maintenanceLease:lease});if(!checkpoint.ok)fail('数据库未完成安全落盘。');
        auth();await service.prepare(task.candidate);
      }
      auth();await service.replace();return status();
    });},
    activate(){return exclusive(async()=>{
      const actor=auth();const before=await service.inspect();if(!['health-pending','active'].includes(before.stage))fail('请先完成替换和健康检查。');
      service.persistRecoveryRecord();auth();
      const ack=await acknowledge({taskId,databasePath,taskDirectory:task.directory});auth();
      await service.activate(ack,(db,rows,evidence)=>{
        const id=Number(rows(db,'SELECT COALESCE(MAX(id),0)+1 AS id FROM audit_log')[0].id),time=new Date(clock()).toISOString();
        const structural=task.record.sourceAmountFormatVersion===2;
        const record={id,createdAt:time,actorId:actor.id,actor:actor.username,action:structural?'订单定价结构升级启用':'金额格式升级启用',entityType:'settings',entityId:0,entityNo:taskId,
          summary:structural?'结构 18 升级为 19，保留原金额与佣金历史':'金额格式 1 升级为 2，历史业务含义保持',detail:{...evidence,sourceSchemaVersion:task.record.sourceSchemaVersion,targetSchemaVersion:task.record.targetSchemaVersion,currencyResolutions:task.record.currencyResolutions,
            ...(task.record.compatibilityPreparation?{compatibilityPreparation:task.record.compatibilityPreparation}:{}),
            ...(task.record.currencyResolutionEvidence?{currencyResolutionEvidence:task.record.currencyResolutionEvidence}:{}),confirmationHash:task.record.confirmationHash}};
        db.run('INSERT INTO audit_log(id,created_at,actor,action,entity_type,entity_id,entity_no,summary,payload_json) VALUES($id,$time,$actor,$action,$type,0,$task,$summary,$payload)',
          {$id:id,$time:time,$actor:actor.username,$action:record.action,$type:'settings',$task:taskId,$summary:record.summary,$payload:JSON.stringify(record)});
      });return status();
    });},
    restore(){return exclusive(async()=>{auth();if(!service.hasEvidence())cancelled=true;else await service.restore();return status();});},
    close(){closed=true;sessionEpoch++;session=null;lease.close();}
  };
}
module.exports={createMoneyMaintenanceController};
