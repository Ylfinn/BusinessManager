const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), Module = require("node:module"), { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname,".."), runRoot = fs.mkdtempSync(path.join(os.tmpdir(),"business-manager-money-reader-guard-"));
const { sealLegacyMoneyReader, schemaVersionWriteTable } = require("../src/store/money-format");
const scalar = (db, sql, params = {}, fallback = null) => { const stmt=db.prepare(sql);try{stmt.bind(params);return stmt.step()?Object.values(stmt.getAsObject())[0]:fallback;}finally{stmt.free();} };
(async()=>{
  const SQL=await require("../vendor/sqljs/node_modules/sql.js")();
  const db=new SQL.Database();db.run("CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT);INSERT INTO schema_migrations VALUES(17,'fixture');");
  assert.throws(()=>sealLegacyMoneyReader(db,scalar),{code:"MONEY_MIGRATION_NOT_READY"});
  db.run("INSERT INTO app_meta VALUES('amount_format_version','2')");
  db.run("BEGIN");sealLegacyMoneyReader(db,scalar);db.run("COMMIT");
  assert.equal(scalar(db,"SELECT MAX(version) FROM schema_migrations"),17);
  assert.equal(schemaVersionWriteTable(db,scalar),"money_v2_schema_migrations");
  assert.throws(()=>db.run("INSERT OR IGNORE INTO schema_migrations(version) VALUES(16)"),/view/);
  sealLegacyMoneyReader(db,scalar);
  db.run("INSERT OR IGNORE INTO money_v2_schema_migrations(version) VALUES(18)");assert.equal(scalar(db,"SELECT MAX(version) FROM schema_migrations"),18);db.close();
  // Use the frozen old application when available; the required guard property
  // above also runs on CI without private audit artifacts.
  const audit=path.join(os.tmpdir(),"business-manager-readonly-audit-7818ecb56a424b92b74e1860dbd80cf4/snapshot");
  if(fs.existsSync(path.join(audit,"src/store.js"))){
    process.env.BUSINESS_MANAGER_USER_DATA=runRoot;process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE="1";process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES="1";
    const old=Module._load;Module._load=function(name,parent,main){if(name==="electron")return{app:{getPath:()=>runRoot}};return old.call(this,name,parent,main);};
    const store=require("../src/store");await store.loadState();const file=store.getSqliteStorePath();
    const prepared=new SQL.Database(fs.readFileSync(file));prepared.run("BEGIN");prepared.run("INSERT OR REPLACE INTO app_meta(key,value) VALUES('amount_format_version','2')");sealLegacyMoneyReader(prepared,scalar);prepared.run("COMMIT");fs.writeFileSync(file,Buffer.from(prepared.export()));prepared.close();
    const fixture=path.join(runRoot,"old-reader.cjs");fs.writeFileSync(fixture,`const Module=require('module');const old=Module._load;Module._load=function(n,p,m){if(n==='electron')return{app:{getPath:()=>process.env.BUSINESS_MANAGER_USER_DATA}};return old.call(this,n,p,m)};require(${JSON.stringify(path.join(audit,"src/store.js"))}).loadState().then(()=>{console.error('UNSAFE_LEGACY_READ');process.exit(2)},e=>{console.log(String(e.message));process.exit(0)});`);
    const before=fs.readFileSync(file),result=spawnSync(process.execPath,[fixture],{env:process.env,windowsHide:true,encoding:"utf8"});
    assert.equal(result.status,0,result.stdout+result.stderr);assert.match(result.stdout,/view|schema_migrations|数据库/);assert.deepEqual(fs.readFileSync(file),before);
  }
  console.log("MONEY_READER_GUARD_PASS (legacy startup cannot write version view; this candidate fixture stays inactive)");
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>console.log(`Evidence: ${runRoot}`));
