'use strict';
const { validateData } = require('./rpc-protocol');
const fail = (message, code='AI_REMINDER_RUN_INVALID') => { throw Object.assign(new Error(message), {code,status:409}); };
function mutateReminderRun(db, action, payload, helpers) {
  if (!helpers.persistentWriter || !db.native) fail('分页提醒评估需要常驻数据库写入进程。', 'AI_PERSISTENT_WRITER_REQUIRED');
  const runId = String(payload.runId || ''), revision = Number(payload.sourceRevision), generation = String(payload.generation || '');
  if (!/^[a-f0-9-]{36}$/i.test(runId) || !Number.isSafeInteger(revision) || revision < 0 || !generation) fail('提醒评估身份或版本无效。');
  db.run(`CREATE TEMP TABLE IF NOT EXISTS ai_reminder_run(run_id TEXT PRIMARY KEY,source_revision INTEGER,generation TEXT,created_at TEXT);
    CREATE TEMP TABLE IF NOT EXISTS ai_reminder_candidate(run_id TEXT,fingerprint TEXT,payload_json TEXT,PRIMARY KEY(run_id,fingerprint)) WITHOUT ROWID;`);
  if (action === 'reminder-run-cancel') {
    db.run('DELETE FROM ai_reminder_candidate WHERE run_id=$id',{$id:runId});
    db.run('DELETE FROM ai_reminder_run WHERE run_id=$id',{$id:runId}); return {cancelled:true};
  }
  const current = helpers.identity();
  if (revision !== current.sourceRevision || generation !== current.generation) fail('评估期间业务数据已变化，原提醒已保留。', 'AI_SOURCE_CHANGED');
  const existing = helpers.rows(db,'SELECT * FROM ai_reminder_run WHERE run_id=$id',{$id:runId})[0];
  if (existing && (existing.source_revision !== revision || existing.generation !== generation)) fail('提醒评估上下文不一致。');
  if (action === 'reminder-run-stage') {
    db.run("DELETE FROM ai_reminder_candidate WHERE run_id IN (SELECT run_id FROM ai_reminder_run WHERE created_at<datetime('now','-6 hours'))");
    db.run("DELETE FROM ai_reminder_run WHERE created_at<datetime('now','-6 hours')");
    if (!existing && Number(helpers.scalar(db,'SELECT COUNT(*) FROM ai_reminder_run',{},0)) >= 4) fail('已有较多提醒评估，请稍后重试。');
    if (!Array.isArray(payload.rows) || payload.rows.length > 200) fail('提醒候选必须分批提交，每批最多200条。');
    validateData(payload.rows,{maxBytes:4*1024*1024});
    db.run("INSERT OR IGNORE INTO ai_reminder_run(run_id,source_revision,generation,created_at) VALUES($id,$revision,$generation,datetime('now'))",{$id:runId,$revision:revision,$generation:generation});
    for (const row of payload.rows) {
      if (!row || !['ai-stock-risk','ai-arrears-reminder'].includes(row.type) || !String(row.fingerprint || '') || !['normal','high','critical'].includes(row.severity)) fail('提醒候选类型、编号或风险级别无效。');
      db.run(`INSERT INTO ai_reminder_candidate(run_id,fingerprint,payload_json) VALUES($id,$fingerprint,$json)
        ON CONFLICT(run_id,fingerprint) DO UPDATE SET payload_json=excluded.payload_json`,{$id:runId,$fingerprint:String(row.fingerprint),$json:JSON.stringify(row)});
    }
    return {staged:true,count:payload.rows.length};
  }
  if (action !== 'reminder-run-complete' || !existing) fail('提醒评估尚未开始或工作进程已重启，原提醒未改变。');
  const detectedCount=Number(helpers.scalar(db,'SELECT COUNT(*) FROM ai_reminder_candidate WHERE run_id=$id',{$id:runId},0));
  const params={$id:runId}, visible=[];
  if (payload.allowStock !== false) visible.push("json_extract(c.payload_json,'$.type')='ai-stock-risk'");
  if (payload.allowArrears !== false) {
    const scoped=Array.isArray(payload.responseScopeSalesReps) ? [...new Set(payload.responseScopeSalesReps.map(value=>String(value).trim().toLowerCase()))] : null;
    if (scoped?.length > 1000) fail('提醒响应授权范围过大。');
    const scopeSql=scoped===null?'1':scoped.length ? "lower(trim(json_extract(c.payload_json,'$.target.salesRep'))) IN ("+scoped.map((value,index)=>{params['$scope'+index]=value;return '$scope'+index;}).join(',')+")" : '0';
    visible.push("(json_extract(c.payload_json,'$.type')='ai-arrears-reminder' AND "+scopeSql+")");
  }
  const freshWhere=`c.run_id=$id AND (${visible.join(' OR ') || '0'}) AND NOT EXISTS(SELECT 1 FROM ai_reminder r WHERE r.fingerprint=c.fingerprint AND r.status='active')`;
  const newCountsByType=Object.fromEntries(helpers.rows(db,`SELECT json_extract(c.payload_json,'$.type') AS type,COUNT(*) AS count FROM ai_reminder_candidate c WHERE ${freshWhere} GROUP BY type`,params).map(row=>[row.type,Number(row.count)]));
  const newCount=Object.values(newCountsByType).reduce((sum,count)=>sum+count,0), freshRows=[];
  for (const type of ['ai-stock-risk','ai-arrears-reminder']) freshRows.push(...helpers.rows(db,`SELECT c.payload_json FROM ai_reminder_candidate c WHERE ${freshWhere}
    AND json_extract(c.payload_json,'$.type')=$type ORDER BY c.fingerprint LIMIT 4`,{...params,$type:type}).map(row=>JSON.parse(row.payload_json)));
  db.run(`UPDATE ai_reminder SET status='resolved',resolved_at=$now WHERE status='active' AND type IN ('ai-stock-risk','ai-arrears-reminder')
    AND NOT EXISTS(SELECT 1 FROM ai_reminder_candidate c WHERE c.run_id=$id AND c.fingerprint=ai_reminder.fingerprint)`,{$id:runId,$now:helpers.now});
  db.run(`INSERT INTO ai_reminder(id,fingerprint,type,severity,status,entity_type,entity_id,title,message,target_json,period,detected_at,last_seen_at,resolved_at)
    SELECT COALESCE(NULLIF(json_extract(payload_json,'$.id'),''),'reminder-'||lower(hex(randomblob(16)))),fingerprint,json_extract(payload_json,'$.type'),json_extract(payload_json,'$.severity'),'active',
      COALESCE(json_extract(payload_json,'$.entityType'),''),COALESCE(json_extract(payload_json,'$.entityId'),''),COALESCE(json_extract(payload_json,'$.title'),''),COALESCE(json_extract(payload_json,'$.message'),''),
      COALESCE(json_extract(payload_json,'$.target'),'{}'),COALESCE(json_extract(payload_json,'$.period'),''),COALESCE(json_extract(payload_json,'$.detectedAt'),$now),$now,NULL
    FROM ai_reminder_candidate WHERE run_id=$id
    ON CONFLICT(fingerprint) DO UPDATE SET severity=excluded.severity,status='active',title=excluded.title,message=excluded.message,
      target_json=excluded.target_json,period=excluded.period,last_seen_at=excluded.last_seen_at,resolved_at=NULL`,{$id:runId,$now:helpers.now});
  db.run('DELETE FROM ai_reminder_candidate WHERE run_id=$id',{$id:runId}); db.run('DELETE FROM ai_reminder_run WHERE run_id=$id',{$id:runId});
  return {completed:true,detectedCount,newCount,newCountsByType,freshRows};
}
module.exports={mutateReminderRun};
