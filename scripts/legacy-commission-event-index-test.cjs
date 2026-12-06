'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),Module=require('node:module');
if(process.argv.includes('--native')&&!process.versions.electron){
  const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});process.exit(r.status??1);
}
const native=require('../src/store/backup-native'),root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-event-index-'));
const {candidateSql}=require('../src/store/legacy-commission-backfill');
const v2Reopen=process.argv.includes('--v2-reopen');
(async()=>{
  const SQL=await require('../vendor/sqljs/node_modules/sql.js')();
  const evidence=[];
  for(const schema of (v2Reopen?[]:['schema.sql','schema-v2.sql']))for(const driver of ['sqljs','native']){
    const db=driver==='sqljs'?new SQL.Database():native.openNativeDatabase(path.join(root,schema+'-'+driver+'.sqlite'));
    const read=(sql,params=[])=>driver==='native'?native.sqlRows(db,sql,params):(()=>{
      const statement=db.prepare(sql);try{statement.bind(params);const result=[];while(statement.step())result.push(statement.getAsObject());return result;}finally{statement.free();}
    })();
    try{
      db.run(fs.readFileSync(path.join(__dirname,'../database',schema),'utf8'));
      const indexes=read('PRAGMA index_list(order_payment)');assert(indexes.some(row=>row.name==='idx_payment_commission_event'));
      assert.deepEqual(read('PRAGMA index_info(idx_payment_commission_event)').map(row=>row.name),['commission_event_key']);
      assert.deepEqual(read('PRAGMA index_info(idx_commission_payable_customer_status)').map(row=>row.name),['customer_id','status','period']);
      // Use the actual candidate query and actual static schema. These stable
      // old rows must remain cheap even when there is no work to repair.
      db.run('PRAGMA foreign_keys=OFF');db.run('BEGIN');
      for(let id=1;id<=10000;id++){
        const event='legacy-index:'+id;
        db.run("INSERT INTO order_payment(id,order_no,commission_event_key,commission_earned,commission_deferred,payload_json) VALUES(?,?,?,?,?,'{}')",[id,'INDEX-'+id,event,100,100]);
        db.run("INSERT INTO customer_commission_ledger(id,event_key,customer_id,customer_name_snapshot,period,event_type,occurred_at,currency_code,earned_amount,deferred_amount,status,source_type,source_id,payment_id,actor,created_at,payload_json) VALUES(?,?,1,'INDEX','2020-01','legacy_payment_earned','2020-01-01','NGN',100,100,'posted','order_payment',?,?, 'system-migration','2020-01-01','{}')",[id,event,String(id),id]);
      }
      db.run('COMMIT');
      const plan=read('EXPLAIN QUERY PLAN '+candidateSql).map(row=>row.detail);
      assert(plan.some(detail=>/SEARCH p USING INDEX idx_payment_commission_event/.test(detail)),JSON.stringify(plan));
      assert(!plan.some(detail=>/\bSCAN p\b/.test(detail)),'Stable legacy rows may not scan all payments for every ledger');
      const started=Date.now();assert.equal(read('SELECT COUNT(*) count FROM ('+candidateSql+')')[0].count,0);
      evidence.push({schema,driver,rows:10000,durationMs:Date.now()-started,plan});
    }finally{db.close();}
  }
  // Fresh native/V1 initialization must add the column before the index; the
  // initial v4 table intentionally lacks the commission event column.
  const runtimeRoot=path.join(root,'runtime');fs.mkdirSync(runtimeRoot);
  process.env.BUSINESS_MANAGER_USER_DATA=runtimeRoot;
  if(v2Reopen)delete process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES;else process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE=process.argv.includes('--native')?'0':'1';
  const original=Module._load;Module._load=function(name,...args){return name==='electron'?{app:{getPath:()=>runtimeRoot}}:original.call(this,name,...args);};
  const store=require('../src/store');await store.loadState();Module._load=original;
  let runtime=native.openNativeDatabase(store.getSqliteStorePath(),{readonly:true});
  try{
    assert(native.sqlRows(runtime,'PRAGMA table_info(order_payment)').some(row=>row.name==='commission_event_key'));
    assert.deepEqual(native.sqlRows(runtime,'PRAGMA index_info(idx_payment_commission_event)').map(row=>row.name),['commission_event_key']);
    assert.deepEqual(native.sqlRows(runtime,'PRAGMA index_info(idx_commission_payable_customer_status)').map(row=>row.name),['customer_id','status','period']);
  }finally{runtime.close();}
  if(v2Reopen){
    const identitySql="SELECT key,value FROM app_meta WHERE key IN ('amount_format_version','ledger_generation','business_revision','dashboard_revision') ORDER BY key";
    runtime=native.openNativeDatabase(store.getSqliteStorePath());
    let identity;
    try{
      assert.equal(String(native.scalar(runtime,"SELECT value FROM app_meta WHERE key='amount_format_version'")),'2');
      identity=native.sqlRows(runtime,identitySql);
      runtime.run('DROP INDEX idx_payment_commission_event; DROP INDEX idx_commission_payable_customer_status;');
    }finally{runtime.close();}
    const health=await store.databaseHealthCheck({analyze:true});
    assert(!health.missingIndexes.includes('idx_payment_commission_event'),JSON.stringify(health));
    assert(!health.missingIndexes.includes('idx_commission_payable_customer_status'),JSON.stringify(health));
    runtime=native.openNativeDatabase(store.getSqliteStorePath(),{readonly:true});
    try{
      assert.deepEqual(native.sqlRows(runtime,'PRAGMA index_info(idx_payment_commission_event)').map(row=>row.name),['commission_event_key']);
      assert.deepEqual(native.sqlRows(runtime,'PRAGMA index_info(idx_commission_payable_customer_status)').map(row=>row.name),['customer_id','status','period']);
      assert.deepEqual(native.sqlRows(runtime,identitySql),identity);
    }finally{runtime.close();}
    const second=await store.databaseHealthCheck();
    assert(!second.missingIndexes.includes('idx_payment_commission_event'));
    assert(!second.missingIndexes.includes('idx_commission_payable_customer_status'));
    evidence.push({mode:'existing-v2-reopen',engine:health.engine,indexesRestored:true,identityPreserved:true});
  }else{
    const child=require('node:child_process').spawnSync(process.execPath,[__filename,'--v2-reopen',...(process.argv.includes('--native')?['--native']:[])],
      {env:process.env,stdio:'inherit',windowsHide:true});
    assert.equal(child.status,0,'Existing V2 startup must restore the indexes in the actual store connection');
  }
  fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({passed:true,evidence},null,2));
  console.log('LEGACY_COMMISSION_EVENT_INDEX_PASS',JSON.stringify({runtime:process.argv.includes('--native')?'native':'sqljs',evidence,root}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
