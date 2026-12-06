const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  let legacy;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native,beforeMigration:async store=>{
    legacy=await store.inspectDatabaseSource();return {};
  }});
  assert.equal(legacy.schemaVersion,17);assert.equal(legacy.amountFormatVersion,1);
  const hash=()=>crypto.createHash('sha256').update(fs.readFileSync(f.file)).digest('hex');
  const before=hash(),source=await f.store.inspectDatabaseSource();
  assert.equal(hash(),before,'source inspection must not migrate or change the ledger');
  assert.equal(source.schemaVersion,19);assert.equal(source.amountFormatVersion,2);
  assert(source.ledgerGeneration.startsWith('fixture-'));
  const {detectDatabaseSource}=require('../src/update-compatibility');
  const classify=raw=>detectDatabaseSource({...raw,sqlitePath:raw.databasePath,amountFormatVersion:raw.amountFormatVersion});
  assert.equal(classify(source).sourceAmountFormatVersion,2);
  let db=new f.SQL.Database(fs.readFileSync(f.file));
  db.run("INSERT INTO app_meta(key,value) VALUES('money_migration_status','candidate-review')");
  fs.writeFileSync(f.file,Buffer.from(db.export()));db.close();
  const candidateHash=hash(),candidate=await f.store.inspectDatabaseSource();
  assert.equal(hash(),candidateHash);
  assert.equal(classify(candidate).classification,'manual-repair-required');
  db=new f.SQL.Database(fs.readFileSync(f.file));
  db.run("UPDATE app_meta SET value='3' WHERE key='amount_format_version'");
  fs.writeFileSync(f.file,Buffer.from(db.export()));db.close();
  const invalidHash=hash(),invalid=await f.store.inspectDatabaseSource();
  assert.equal(hash(),invalidHash);assert.equal(invalid.quickCheck,'error');
  assert.equal(classify(invalid).classification,'corrupt-database');
  console.log('MONEY_V2_UPDATE_SOURCE_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
