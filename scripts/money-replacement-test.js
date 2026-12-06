const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  let source;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native,beforeMigration:async store=>{
    source=await store.captureMoneyMigrationSource();
    const repeated=await store.captureMoneyMigrationSource();
    assert.equal(repeated.sourceDatabaseHash,source.sourceDatabaseHash,'unchanged source produces a stable physical snapshot hash');return {};
  }});
  const candidate=await require('../src/store/money-candidate').prepareMoneyCandidate(source.backup,{confirmSingleCurrencyLegacy:true,
    sourceDatabaseBytes:source.sourceDatabaseBytes,sourceDatabaseHash:source.sourceDatabaseHash});
  const {createMoneyReplacement}=require('../src/store/money-replacement');
  const make=()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-replace-')),databasePath=path.join(root,'business-manager.sqlite'),taskDirectory=path.join(root,'task');
    fs.mkdirSync(taskDirectory);fs.writeFileSync(databasePath,source.sourceDatabaseBytes);
    let failAt='',leased=true;
    const options={databasePath,taskDirectory,taskId:candidate.taskId,maxSchemaVersion:19,assertQuiescent:()=>leased,captureCurrent:async()=>source,
      fault:stage=>{if(stage===failAt)throw Error('power interruption '+stage);}};
    return {root,databasePath,taskDirectory,options,open:()=>createMoneyReplacement(options),interrupt:stage=>{failAt=stage;},lease:value=>{leased=value;}};
  };
  const hash=file=>require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  for(const boundary of ['after-prepared','after-original-move','after-candidate-install','after-original-restore']){
    const run=make(),originalHash=hash(run.databasePath);run.interrupt(boundary);let service=run.open();
    if(boundary==='after-prepared')await assert.rejects(service.prepare(candidate),/power interruption/);
    else {await service.prepare(candidate);if(boundary==='after-original-restore'){await service.replace();await assert.rejects(service.restore(),/power interruption/);}else await assert.rejects(service.replace(),/power interruption/);}
    run.interrupt('');service=run.open();assert.equal((await service.inspect()).canRestore,true,boundary);
    assert.equal((await service.restore()).stage,'rolled-back');assert.equal(hash(run.databasePath),originalHash,boundary+' restores byte-identical original');
  }
  const run=make(),service=run.open();run.lease(false);await assert.rejects(service.prepare(candidate),/排他维护/);run.lease(true);
  await service.prepare(candidate);await service.replace();assert.equal((await service.inspect()).stage,'health-pending');
  const read=()=>new f.SQL.Database(fs.readFileSync(run.databasePath));let db=read();let control;
  try{control=f.rows(db,'SELECT * FROM money_migration_control')[0];assert.throws(()=>db.run("UPDATE system_config SET value='changed'"),/MONEY_MAINTENANCE_WRITE_BLOCKED/);}finally{db.close();}
  const ack=require('../launcher-src/launcher').commitMoneyActivation({taskId:candidate.taskId,databasePath:run.databasePath,taskDirectory:run.taskDirectory,ownerPid:process.pid});
  const beforeAuditFailure=hash(run.databasePath);
  await assert.rejects(service.activate({...ack,nonce:'wrong'},()=>{}),/不一致/);
  await assert.rejects(service.activate(ack,()=>{throw Error('audit failed');}),/audit failed/);assert.equal(hash(run.databasePath),beforeAuditFailure);
  run.interrupt('after-activation-image');
  await assert.rejects(service.activate(ack,(db)=>db.run("INSERT INTO audit_log(id,action,payload_json) VALUES(900000,'money-activated','{}')")),/power interruption/);
  assert.equal(hash(run.databasePath),beforeAuditFailure,'uncommitted activation image does not change the installed DB');
  assert.equal((await run.open().inspect()).stage,'health-pending');
  run.interrupt('after-activation-commit');
  await assert.rejects(service.activate(ack,(db)=>db.run("INSERT INTO audit_log(id,action,payload_json) VALUES(900000,'money-activated','{}')")),/power interruption/);
  run.interrupt('');const restarted=run.open();assert.equal((await restarted.inspect()).stage,'active');
  await assert.rejects(restarted.restore(),{code:'MONEY_ROLLBACK_NEW_WRITES'});
  assert.equal((await restarted.activate(ack,()=>{throw Error('duplicate audit');})).alreadyActive,true);
  await assert.rejects(restarted.activate({...ack,nonce:'wrong'},()=>{}),/不一致/);
  db=read();try{db.run("UPDATE system_config SET value=value||'-new' WHERE code='company_name'");fs.writeFileSync(run.databasePath,Buffer.from(db.export()));}finally{db.close();}
  const afterWrite=hash(run.databasePath);await assert.rejects(run.open().restore(),{code:'MONEY_ROLLBACK_NEW_WRITES'});assert.equal(hash(run.databasePath),afterWrite);
  const wal=make();await wal.open().prepare(candidate);await wal.open().replace();fs.writeFileSync(wal.databasePath+'-wal','new transactions');
  await assert.rejects(wal.open().restore(),/日志或连接/);
  const changed=make();await changed.open().prepare(candidate);await changed.open().replace();fs.appendFileSync(changed.databasePath,'unexpected-change');
  assert.equal((await changed.open().inspect()).canRestore,false);await assert.rejects(changed.open().restore(),{code:'MONEY_ROLLBACK_NEW_WRITES'});
  const damagedBackup=make();await damagedBackup.open().prepare(candidate);await damagedBackup.open().replace();
  fs.appendFileSync(path.join(damagedBackup.taskDirectory,'rollback-original.sqlite'),'corrupt');
  assert.equal((await damagedBackup.open().inspect()).canRestore,false);
  const beforeRefusedRestore=hash(damagedBackup.databasePath);await assert.rejects(damagedBackup.open().restore(),/备份缺失或校验失败/);assert.equal(hash(damagedBackup.databasePath),beforeRefusedRestore);
  const staleSource=make();staleSource.options.captureCurrent=async()=>({...source,sourceDatabaseHash:'f'.repeat(64)});
  const beforeStale=hash(staleSource.databasePath);await assert.rejects(staleSource.open().prepare(candidate),{code:'MONEY_MIGRATION_SOURCE_CHANGED'});assert.equal(hash(staleSource.databasePath),beforeStale);
  const partialWrite=make(),createWriteStream=fs.createWriteStream;let injected=false;
  fs.createWriteStream=function(file,options){
    const stream=createWriteStream.call(this,file,options);
    if(String(file).includes('rollback-original.sqlite.writing-'))stream._write=function(chunk,_encoding,done){
      injected=true;fs.write(this.fd,chunk,0,Math.min(64,chunk.length),null,error=>done(error||Object.assign(Error('injected disk full'),{code:'ENOSPC'})));
    };
    return stream;
  };
  try{await assert.rejects(partialWrite.open().prepare(candidate),/injected disk full/);assert(injected);}finally{fs.createWriteStream=createWriteStream;}
  assert.equal(fs.existsSync(path.join(partialWrite.taskDirectory,'rollback-original.sqlite')),false,'partial backup is not published');
  await partialWrite.open().prepare(candidate);await partialWrite.open().replace();await partialWrite.open().restore();
  for(const boundary of ['after-original-move','after-candidate-install','after-activation-image','after-activation-commit']){
    const killed=make(),originalHash=hash(killed.databasePath),config=path.join(killed.root,'process-test.json');
    fs.writeFileSync(config,JSON.stringify({databasePath:killed.databasePath,taskDirectory:killed.taskDirectory,taskId:candidate.taskId,maxSchemaVersion:19,candidate,
      source:{sourceDatabaseHash:source.sourceDatabaseHash,sourceRevision:source.sourceRevision}}));
    const child=require('node:child_process').fork(path.join(__dirname,'fixtures/money-replacement-interruption.cjs'),[config,boundary],{windowsHide:true,stdio:['ignore','ignore','pipe','ipc']});
    try{
      await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('interruption point not reached: '+boundary)),15000);child.once('message',()=>{clearTimeout(timer);resolve();});child.once('exit',code=>{clearTimeout(timer);reject(Error('worker exited '+code));});});
      const exit=new Promise(resolve=>child.once('exit',resolve));child.kill();await exit;
      const recovered=killed.open(),status=await recovered.inspect();
      if(boundary==='after-activation-commit'){assert.equal(status.stage,'active');await assert.rejects(recovered.restore(),{code:'MONEY_ROLLBACK_NEW_WRITES'});}
      else {assert(status.canRestore,boundary);await recovered.restore();assert.equal(hash(killed.databasePath),originalHash);}
    }finally{if(child.exitCode===null)child.kill();}
  }
  console.log('MONEY_REPLACEMENT_PASS',native?'native-source':'sqljs-source',run.root);
})().catch(error=>{console.error(error.code,error.stack);process.exitCode=1;});
