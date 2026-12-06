const fs=require('node:fs');
(async()=>{
  const [file,boundary]=process.argv.slice(2),config=JSON.parse(fs.readFileSync(file,'utf8'));
  const service=require('../../src/store/money-replacement').createMoneyReplacement({...config,assertQuiescent:()=>true,captureCurrent:async()=>config.source,
    fault:stage=>{if(stage===boundary){process.send({stage});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);}}});
  await service.prepare(config.candidate);await service.replace();
  if(boundary.startsWith('after-activation')){
    const SQL=await require('../../vendor/sqljs/node_modules/sql.js')(),db=new SQL.Database(fs.readFileSync(config.databasePath));
    let control;try{const stmt=db.prepare('SELECT * FROM money_migration_control');try{stmt.step();control=stmt.getAsObject();}finally{stmt.free();}}finally{db.close();}
    const ack=require('../../launcher-src/launcher').commitMoneyActivation({taskId:config.taskId,databasePath:config.databasePath,taskDirectory:config.taskDirectory,ownerPid:process.pid});
    await service.activate(ack,db=>db.run("INSERT INTO audit_log(id,action,payload_json) VALUES(900001,'activated-after-process-test','{}')"));
  }
  process.exit(0);
})().catch(error=>{console.error(error.stack);process.exit(1);});
