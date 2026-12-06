const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { Miniflare } = require("./miniflare-test-runtime");
const { unstable_splitSqlQuery: split } = require("../cloud/worker/node_modules/wrangler");
const root = path.resolve(__dirname,".."), runRoot = fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-backup-generation-migration-"));
const mf = new Miniflare({ modules:true,script:"export default{fetch(){return new Response('fixture')}}",compatibilityDate:"2026-07-19",d1Databases:["DB"],d1Persist:path.join(runRoot,"d1") });
const tables = ["backup_upload","cloud_backup","backup_upload_chunk","restore_token","backup_manifest_operation","account_backup_usage"];
async function main() {
  const db = await mf.getD1Database("DB");
  for (const file of fs.readdirSync(path.join(root,"cloud/worker/migrations")).filter((file)=>file.endsWith(".sql")&&Number(file.slice(0,4))<17).sort()) {
    await db.batch(split(fs.readFileSync(path.join(root,"cloud/worker/migrations",file),"utf8")).map((sql)=>db.prepare(sql)));
  }
  const now = new Date().toISOString();
  await db.batch([
    db.prepare("INSERT INTO account(id,username,username_key,auth_salt,password_hash,recovery_hash,status,created_at,updated_at,unlicensed_expires_at) VALUES('migration','migration','migration','salt','password','recovery','active',?,?,'2099-01-01T00:00:00Z')").bind(now,now),
    db.prepare("INSERT INTO account_license(account_id,status,perpetual,expires_at,max_devices,cloud_quota_bytes,features_json,update_channel,last_duration_unit,last_duration_value,version,updated_at) VALUES('migration','active',1,NULL,2,100000,'[\"backup\"]','stable','day',1,1,?)").bind(now),
    db.prepare("INSERT INTO device(id,account_id,install_id,name,platform,arch,app_version,status,activated_at,last_seen_at,public_key_jwk) VALUES('device','migration','migration-install-0001','Fixture','win32','x64','0.1.24','active',?,?,'{}')").bind(now,now),
    db.prepare("INSERT INTO backup_upload(id,account_id,device_id,local_date,app_version,schema_version,original_bytes,expected_bytes,chunk_count,wrapped_key,key_version,object_prefix,status,created_at,expires_at,chunk_tracking_version) VALUES('upload','migration','device','2026-09-30','0.1.24',16,5,5,1,'wrapped','v1','uploads/fixture','uploading',?,'2099-01-01T00:00:00Z',2)").bind(now),
    db.prepare("INSERT INTO backup_upload_chunk(upload_id,chunk_index,byte_size,digest,status,created_at) VALUES('upload',0,5,'digest','complete',?)").bind(now),
    db.prepare("INSERT INTO cloud_backup(id,account_id,device_id,local_date,app_version,schema_version,original_bytes,stored_bytes,chunk_count,wrapped_key,key_version,manifest_json,object_prefix,health_status,retained_class,created_at) VALUES('backup','migration','device','2026-09-30','0.1.24',16,7,7,1,'wrapped','v1','{}','backups/fixture','healthy','daily',?)").bind(now),
    db.prepare("INSERT INTO restore_token(id,account_id,backup_id,token_hash,purpose,expires_at,created_at) VALUES('restore','migration','backup','hash','seller-package','2099-01-01T00:00:00Z',?)").bind(now),
    db.prepare("INSERT INTO backup_manifest_operation(id,backup_id,object_key,expires_at,created_at) VALUES('operation','backup','backups/fixture/manifests/pending','2099-01-01T00:00:00Z',?)").bind(now)
  ]);
  const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async(table)=>[table,(await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results.map(({ledger_generation,...row})=>row)])));
  const before = await snapshot();
  const sql = split(fs.readFileSync(path.join(root,"cloud/worker/migrations/0017_backup_ledger_generation.sql"),"utf8"));
  const bad = sql.map((statement)=>db.prepare(statement));
  bad.splice(14,0,db.prepare("INSERT INTO account_backup_usage(account_id,committed_bytes,reserved_bytes,updated_at) VALUES('bad',-1,0,'now')"));
  await assert.rejects(db.batch(bad));
  assert.deepEqual(await snapshot(),before,"failed migration rolls back source rows and quota accounting");
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('cloud_backup') WHERE name='ledger_generation'").first()).count,0);
  await db.batch(sql.map((statement)=>db.prepare(statement)));
  assert.deepEqual(await snapshot(),before,"successful migration preserves bytes, references, IDs, timestamps and quota");
  assert.equal((await db.prepare("PRAGMA foreign_key_check").all()).results.length,0);
  assert.equal((await db.prepare("SELECT ledger_generation FROM cloud_backup WHERE id='backup'").first()).ledger_generation,"");
  await assert.rejects(db.batch(sql.map((statement)=>db.prepare(statement))),"reapplying cannot erase generation tags");
  assert.deepEqual(await snapshot(),before);
  fs.writeFileSync(path.join(runRoot,"results.json"),JSON.stringify({passed:true,counts:Object.fromEntries(Object.entries(before).map(([table,rows])=>[table,rows.length]))},null,2));
  console.log("BACKUP_GENERATION_MIGRATION_PASS (nonempty data, quota, foreign keys, injected rollback, repeated-application guard)");
}
main().catch((error)=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{await mf.dispose();console.log(`Evidence: ${runRoot}`);});
