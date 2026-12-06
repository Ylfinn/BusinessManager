const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Worker } = require("worker_threads");
const { pathToFileURL } = require("url");
const { Miniflare } = require("./miniflare-test-runtime");
const { unstable_splitSqlQuery: splitSqlQuery } = require("../cloud/worker/node_modules/wrangler");
const { withTimeout } = require("./test-paths");

function failingDatabase(real, matcher, phase = "after") {
  let pending = true;
  const fail = (sql, stage) => {
    if (pending && phase === stage && matcher.test(sql)) { pending = false; throw new Error("injected-d1-response-failure"); }
  };
  const statement = (inner, sql) => ({ inner, sql,
    bind(...args) { return statement(inner.bind(...args),sql); },
    async run() { fail(sql,"before"); const result=await inner.run(); fail(sql,"after"); return result; },
    first: (...args) => inner.first(...args), all: (...args) => inner.all(...args)
  });
  return { prepare:sql=>statement(real.prepare(sql),sql), async batch(statements) {
    fail(statements[0].sql,"before"); const result=await real.batch(statements.map(row=>row.inner)); fail(statements[0].sql,"after"); return result;
  } };
}

(async()=>{
  const mf=new Miniflare({script:"export default {fetch(){return new Response('ok')}}",modules:true,
    compatibilityDate:"2026-07-19",d1Databases:["DB"],r2Buckets:["BACKUPS"]});
  try {
    const DB=await mf.getD1Database("DB"),BACKUPS=await mf.getR2Bucket("BACKUPS");
    const env={DB,BACKUPS,AUTH_TOKEN_PEPPER:"isolated-upload-regression",BACKUP_KEY_ID:"backup-v1"};
    const {handleBackups,cleanupBackups}=await import("../cloud/worker/src/backups.js");
    const {issueSession}=await import("../cloud/worker/src/core.js");
    const migrationRoot=path.join(__dirname,"../cloud/worker/migrations");
    for(const file of fs.readdirSync(migrationRoot).filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort()) {
      for(const sql of splitSqlQuery(fs.readFileSync(path.join(migrationRoot,file),"utf8")))await DB.prepare(sql).run();
    }
    let sequence=0;
    async function account() {
      const id=`upload-audit-${++sequence}`,now=new Date().toISOString();
      await DB.prepare(`INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at)
        VALUES(?,?,?,'fixture','fixture','fixture','active',?,?,'2099-01-01T00:00:00.000Z')`).bind(id,id,id,now,now).run();
      await DB.prepare(`INSERT INTO account_license(account_id,perpetual,max_devices,cloud_quota_bytes,features_json,updated_at)
        VALUES(?,1,2,128,'["backup"]',?)`).bind(id,now).run();
      await DB.prepare("INSERT INTO device(id,account_id,install_id,activated_at,last_seen_at) VALUES(?,?,?,?,?)").bind(id,id,id,now,now).run();
      const session=await issueSession(env,id),bytes=Buffer.alloc(64,sequence),digest=crypto.createHash("sha256").update(bytes).digest("base64url");
      const fixture={id,bytes,digest};
      fixture.workerRequest=operation=>({module:pathToFileURL(path.join(__dirname,"../cloud/worker/src/backups.js")).href,
        route:`/v1/backups/${fixture.uploadId}/${operation==="chunk"?"chunks/0":"complete"}`,operation,
        headers:{authorization:`Bearer ${session.accessToken}`,"x-backup-sha256":digest,"content-type":"application/json"},
        body:operation==="chunk"?new Uint8Array(bytes):JSON.stringify({chunks:[{index:0,iv:"A".repeat(16),tag:"B".repeat(22),sha256:digest,size:64}]})});
      fixture.call=async(route,body,overrides={})=>{
        const binary=Buffer.isBuffer(body),headers={authorization:`Bearer ${session.accessToken}`,"content-type":binary?"application/octet-stream":"application/json"};
        if(binary)headers["x-backup-sha256"]=crypto.createHash("sha256").update(body).digest("base64url");
        try {
          const response=await handleBackups(new Request("https://isolated.invalid"+route,{method:binary?"PUT":"POST",headers,body:binary?body:JSON.stringify(body)}),{...env,...overrides},route);
          return {status:response.status,body:await response.json()};
        } catch(error) { return {status:error.status||500,error:error.code||error.message}; }
      };
      fixture.begin=async(overrides={})=>{
        const result=await fixture.call("/v1/backups/begin",{installId:id,localDate:"2026-09-10",appVersion:"test",schemaVersion:16,originalBytes:64,
          expectedBytes:64,chunkCount:1,wrappedKey:"W".repeat(64),keyVersion:"backup-v1",...overrides});
        if(result.body?.uploadId)fixture.uploadId=result.body.uploadId;
        return result;
      };
      fixture.chunk=(overrides={})=>fixture.call(`/v1/backups/${fixture.uploadId}/chunks/0`,bytes,overrides);
      fixture.complete=(overrides={})=>fixture.call(`/v1/backups/${fixture.uploadId}/complete`,{chunks:[{index:0,iv:"A".repeat(16),tag:"B".repeat(22),sha256:digest,size:64}]},overrides);
      fixture.expireClaims=()=>DB.batch([
        DB.prepare("UPDATE backup_upload_chunk SET claim_until='2000-01-01' WHERE upload_id=?").bind(fixture.uploadId),
        DB.prepare("UPDATE backup_upload SET completion_claim_until='2000-01-01' WHERE id=?").bind(fixture.uploadId)
      ]);
      fixture.cleanup=async()=>{
        await DB.prepare("UPDATE backup_upload SET expires_at='2000-01-01' WHERE id=?").bind(fixture.uploadId).run();
        await DB.prepare("UPDATE backup_object_cleanup SET next_attempt_at='2000-01-01' WHERE source_id=?").bind(fixture.uploadId).run();
        await cleanupBackups(env);
      };
      fixture.usage=()=>DB.prepare("SELECT committed_bytes,reserved_bytes FROM account_backup_usage WHERE account_id=?").bind(id).first();
      fixture.prefix=()=>`accounts/${id}/devices/${id}/backups/${fixture.uploadId}`;
      assert.equal((await fixture.begin()).status,201);
      return fixture;
    }
    async function interruptHandler(fixture,operation,stage) {
      const source=`const {parentPort,workerData}=require('worker_threads');
        const pending=new Map();let sequence=0;
        parentPort.on('message',m=>{const entry=pending.get(m.id);if(!entry)return;pending.delete(m.id);m.error?entry.reject(new Error(m.error)):entry.resolve(m.value);});
        const rpc=(kind,method,args)=>new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject});parentPort.postMessage({id,kind,method,args});});
        const statement=(sql,args=[])=>({sql,args,bind(...next){return statement(sql,next)},run(){return rpc('db','run',[sql,args])},first(...next){return rpc('db','first',[sql,args,next])},all(){return rpc('db','all',[sql,args])}});
        const DB={prepare:statement,batch:statements=>rpc('db','batch',statements.map(row=>({sql:row.sql,args:row.args})))};
        const BACKUPS=Object.fromEntries(['put','head','get','list','delete'].map(method=>[method,(...args)=>rpc('r2',method,args)]));
        (async()=>{const {handleBackups}=await import(workerData.module);
          const response=await handleBackups(new Request('https://isolated.invalid'+workerData.route,{method:workerData.operation==='chunk'?'PUT':'POST',headers:workerData.headers,body:workerData.body}),
            {DB,BACKUPS,AUTH_TOKEN_PEPPER:'isolated-upload-regression',BACKUP_KEY_ID:'backup-v1'},workerData.route);
          parentPort.postMessage({unexpected:true,status:response.status});
        })().catch(error=>parentPort.postMessage({unexpected:true,error:error.message}));`;
      let resolveGate,rejectGate,stopped=false;
      const reached=new Promise((resolve,reject)=>{resolveGate=resolve;rejectGate=reject;});
      const child=new Worker(source,{eval:true,workerData:fixture.workerRequest(operation)});
      child.on("error",rejectGate);
      child.on("message",async message=>{
        if(message.unexpected){rejectGate(new Error(JSON.stringify(message)));return;}
        try {
          let value;
          if(message.kind==="db") {
            if(message.method==="batch")value=await DB.batch(message.args.map(row=>DB.prepare(row.sql).bind(...row.args)));
            else {const [sql,args,options=[]]=message.args;value=await DB.prepare(sql).bind(...args)[message.method](...options);}
          } else {
            const gate=message.method==="put" && !message.args[2]?.customMetadata?.uploadClaim;
            if(gate && stage==="before"){resolveGate();return;}
            const result=await BACKUPS[message.method](...message.args);
            if(gate && stage==="after"){resolveGate();return;}
            value=result && ["head","put"].includes(message.method)?{etag:result.etag,size:result.size,customMetadata:result.customMetadata}:result;
          }
          if(!stopped)child.postMessage({id:message.id,value});
        } catch(error){if(!stopped)child.postMessage({id:message.id,error:error.message});}
      });
      const timer=setTimeout(()=>rejectGate(new Error("Upload interruption point was not reached")),20000);
      try {await reached;} finally {clearTimeout(timer);stopped=true;await child.terminate();}
    }
    for(const operation of ["chunk","complete"])for(const stage of ["before","after"]) {
      const fixture=await account();if(operation==="complete")await fixture.chunk();
      await interruptHandler(fixture,operation,stage);
      assert.equal((await (operation==="chunk"?fixture.chunk():fixture.complete())).error,"BACKUP_UPLOAD_BUSY");
      assert.deepEqual(await fixture.usage(),{committed_bytes:0,reserved_bytes:64});
      await fixture.expireClaims();
      assert.equal((await fixture.chunk()).status,200);
      assert.equal((await fixture.complete()).status,200);
      assert.deepEqual(await fixture.usage(),{committed_bytes:64,reserved_bytes:0});
      console.log(`UPLOAD_PROCESS_INTERRUPTION_PASS ${operation}-${stage}`);
    }
    for(const [name,matcher,phase,operation] of [
      ["chunk-claim-response",/^UPDATE backup_upload_chunk SET status='writing'/,"after","chunk"],
      ["chunk-finalize",/^UPDATE backup_upload SET inflight_writes=MAX/,"before","chunk"],
      ["completion-claim-response",/^UPDATE backup_upload SET completion_claim=\?/,"after","complete"],
      ["missing-chunk-release",/^UPDATE backup_upload SET completion_claim=NULL/,"before","missing"]
    ]) {
      const fixture=await account();
      if(operation==="complete")assert.equal((await fixture.chunk()).status,200);
      const overridden={DB:failingDatabase(DB,matcher,phase)};
      const failed=await (operation==="chunk"?fixture.chunk(overridden):fixture.complete(overridden));
      assert.equal(failed.status,500,name);
      assert.equal((await (operation==="chunk"?fixture.chunk():fixture.complete())).error,"BACKUP_UPLOAD_BUSY",name);
      assert.deepEqual(await fixture.usage(),{committed_bytes:0,reserved_bytes:64});
      await fixture.expireClaims();
      assert.equal((await fixture.chunk()).status,200,name);
      assert.equal((await fixture.complete()).status,200,name);
      assert.equal((await fixture.complete()).status,200,name);
      assert.deepEqual(await fixture.usage(),{committed_bytes:64,reserved_bytes:0},name);
      const row=await DB.prepare("SELECT uploaded_chunks,uploaded_bytes FROM backup_upload WHERE id=?").bind(fixture.uploadId).first();
      assert.deepEqual(row,{uploaded_chunks:1,uploaded_bytes:64});
      console.log("UPLOAD_RECOVERY_PASS "+name);
    }
    for(const operation of ["chunk","complete"])for(const stage of ["marker","payload"]) {
      const fixture=await account();if(operation==="complete")await fixture.chunk();
      let enter,release,gatePending=true;
      const entered=new Promise(resolve=>{enter=resolve;}),released=new Promise(resolve=>{release=resolve;});
      const bucket={head:(...args)=>BACKUPS.head(...args),get:(...args)=>BACKUPS.get(...args),list:(...args)=>BACKUPS.list(...args),delete:(...args)=>BACKUPS.delete(...args),
        async put(key,body,options) {
          const marker=Boolean(options?.customMetadata?.uploadClaim);
          if(gatePending && (operation==="chunk"?key.endsWith(".bin"):key.endsWith("manifest.json")) && marker===(stage==="marker")) {
            gatePending=false;enter();await released;
          }
          return BACKUPS.put(key,body,options);
        }};
      const running=operation==="chunk"?fixture.chunk({BACKUPS:bucket}):fixture.complete({BACKUPS:bucket});
      let primaryError;
      try {
        await withTimeout((async () => {
          await Promise.race([entered, running.then(() => {throw new Error(`Upload ${operation}-${stage} settled before reaching the controlled write.`);})]);
          await fixture.expireClaims();await fixture.cleanup();
          assert.deepEqual(await fixture.usage(),{committed_bytes:0,reserved_bytes:0});
          release();assert.equal((await running).error,"BACKUP_UPLOAD_EXPIRED");
          assert.equal((await BACKUPS.list({prefix:fixture.prefix()+"/"})).objects.length,0,"A late write cannot recreate a cleaned-up backup.");
          console.log(`UPLOAD_RETIREMENT_PASS ${operation}-${stage}`);
        })(),5000);
      } catch(error) {primaryError=error;throw error;}
      finally {
        release();
        try {await withTimeout(running,5000);}
        catch(error) {if(primaryError)primaryError.cleanupError=error;else throw error;}
      }
    }
    // Empty markers have identical ETags. Unique claim bodies must fence older
    // payloads even when a new uploader has already created the next marker.
    const old=await BACKUPS.put("control-test","old-claim"),next=await BACKUPS.put("control-test","new-claim",{onlyIf:{etagMatches:old.etag}});
    assert.notEqual(old.etag,next.etag);
    assert.equal(await BACKUPS.put("control-test",Buffer.alloc(64),{onlyIf:{etagMatches:old.etag}}),null);
    await BACKUPS.delete("control-test");
    {
      const fixture=await account();await fixture.cleanup();
      for(const index of [1,2]) {
        const prefix=`accounts/${fixture.id}/devices/${fixture.id}/backups/orphan-${index}`;
        await DB.prepare(`INSERT INTO backup_object_cleanup(id,object_prefix,source_kind,source_id,account_id,next_attempt_at,created_at)
          VALUES(?,?,'upload',?,?,'2000-01-01','2000-01-01')`).bind(`orphan-${fixture.id}-${index}`,prefix,`missing-${fixture.id}-${index}`,fixture.id).run();
        await BACKUPS.put(prefix+"/chunks/000000.bin",Buffer.alloc(64));
      }
      assert.equal((await fixture.begin({expectedBytes:128,originalBytes:128})).status,201);
      assert.equal(await DB.prepare("SELECT COUNT(*) n FROM backup_object_cleanup WHERE account_id=? AND completed_at IS NULL AND retained_bytes=0").bind(fixture.id).first("n"),0);
      assert.deepEqual(await fixture.usage(),{committed_bytes:0,reserved_bytes:128});
    }
    {
      const fixture=await account();
      await DB.prepare("UPDATE backup_upload SET chunk_tracking_version=1,uploaded_bytes=96 WHERE id=?").bind(fixture.uploadId).run();
      await BACKUPS.put(fixture.prefix()+"/chunks/000000.bin",Buffer.alloc(96),{customMetadata:{sha256:"legacy-digest"}});
      assert.equal((await fixture.begin({localDate:"2026-09-11"})).status,201,"Before accepting a new upload, legacy extra bytes must be accounted and cleaned.");
      assert.deepEqual(await fixture.usage(),{committed_bytes:0,reserved_bytes:64});
    }
  } finally {await withTimeout(mf.dispose(),10000);}
})().then(()=>console.log("AUDIT_UPLOAD_REGRESSION_PASS")).catch(error=>{console.error(error);process.exitCode=1;});
