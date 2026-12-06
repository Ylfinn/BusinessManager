const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-maintenance-'));
  const SQL=native?null:await require('../vendor/sqljs/node_modules/sql.js')();
  const raw=native?new (require('../vendor/native-sqlite/node_modules/better-sqlite3'))(path.join(root,'candidate.sqlite')):new SQL.Database();
  const params=p=>Object.fromEntries(Object.entries(p).map(([k,v])=>[k.replace(/^[$:@]/,''),v]));
  const db=native?{run(sql,p){return p?raw.prepare(sql).run(params(p)):raw.exec(sql);}}:raw;
  const rows=(_db,sql,p={})=>{if(native)return raw.prepare(sql).all(params(p));const s=raw.prepare(sql);try{s.bind(p);const r=[];while(s.step())r.push(s.getAsObject());return r;}finally{s.free();}};
  try {
    db.run("CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT);INSERT INTO app_meta VALUES('money_migration_status','candidate-review');CREATE TABLE sales_order(id INTEGER PRIMARY KEY,amount INTEGER);INSERT INTO sales_order VALUES(1,1234);CREATE TABLE audit_log(id INTEGER PRIMARY KEY,detail TEXT)");
    const m=require('../src/store/money-maintenance');
    m.installCandidateWriteBarrier(db,rows,{taskId:'task-1',generation:'generation-1',sourceDatabaseHash:'a'.repeat(64),sourceSnapshotHash:'b'.repeat(64),sourceRevision:7,confirmationHash:'c'.repeat(64)});
    const blocked=()=>{
      for(const sql of ['INSERT INTO sales_order VALUES(2,5678)','UPDATE sales_order SET amount=9999','DELETE FROM sales_order',"UPDATE app_meta SET value='active'"])assert.throws(()=>db.run(sql),/MONEY_MAINTENANCE_WRITE_BLOCKED/);
      assert.deepEqual(rows(db,'SELECT * FROM sales_order'),[{id:1,amount:1234}]);
    };
    blocked();assert.throws(()=>m.markHealthPending(db,rows,{taskId:'old',generation:'generation-1'}),/不一致/);
    m.markHealthPending(db,rows,{taskId:'task-1',generation:'generation-1'});blocked();
    const reopened=native?new (require('../vendor/native-sqlite/node_modules/better-sqlite3'))(path.join(root,'candidate.sqlite')):new SQL.Database(new Uint8Array(raw.export()));
    try {
      assert.throws(()=>native?reopened.prepare('DELETE FROM sales_order').run():reopened.run('DELETE FROM sales_order'),/MONEY_MAINTENANCE_WRITE_BLOCKED/,'reopening must not release the write barrier');
    }finally{reopened.close();}
    const control=m.readControl(db,rows),ack={taskId:'task-1',generation:'generation-1',nonce:control.activation_nonce};
    assert.throws(()=>m.activateAfterAcknowledgement(db,rows,{...ack,nonce:'wrong'},()=>{}),/不一致/);
    assert.throws(()=>m.activateAfterAcknowledgement(db,rows,ack,()=>{db.run("INSERT INTO audit_log VALUES(1,'partial')");throw Error('injected audit failure');}),/injected/);
    assert.equal(m.readControl(db,rows).stage,'health-pending');assert.equal(rows(db,'SELECT * FROM audit_log').length,0);blocked();
    const result=m.activateAfterAcknowledgement(db,rows,ack,()=>db.run("INSERT INTO audit_log VALUES(1,'activated')"));
    assert.equal(result.alreadyActive,false);db.run('INSERT INTO sales_order VALUES(2,5678)');
    assert.equal(m.activateAfterAcknowledgement(db,rows,ack,()=>{throw Error('duplicate audit');}).alreadyActive,true);
    assert.throws(()=>m.markHealthPending(db,rows,{taskId:'task-1',generation:'generation-1'}),/已启用/);
    assert.equal(rows(db,'SELECT COUNT(*) AS n FROM sales_order')[0].n,2);
    db.run('DELETE FROM money_migration_control');assert.throws(()=>db.run('DELETE FROM sales_order'),/MONEY_MAINTENANCE_WRITE_BLOCKED/);
    console.log('MONEY_MAINTENANCE_PASS',native?'native':'sqljs',root);
  }finally{raw.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
