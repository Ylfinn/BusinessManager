'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const native=require('../src/store/backup-native'),backup=require('../src/store/business-backup');
(async()=>{
  let source;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',beforeMigration:async store=>{
    const act=(name,value)=>store.mutateActionInDatabase(name,{...value,actor:'admin'});
    await act('desktop-sales-rep-save',{name:'File rep',baseSalary:120,commissionRate:0});
    await act('desktop-customer-save',{name:'File buyer',salesRep:'File rep',returnBalance:0,commissionBalance:0});
    const category=await act('desktop-goods-category-save',{name:'File goods'}),goods=await act('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:12,stock:10});
    const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'File buyer',items:[{goodsId:goods.id,quantity:2}],actor:'admin'})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:12,collection:true,actor:'admin'});
    source=await store.captureMoneyMigrationSource({fileMode:true});return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
  }});
  const extra=native.openNativeDatabase(source.sourceDatabasePath);
  try{extra.run("CREATE TABLE local_file_candidate_secret(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO local_file_candidate_secret VALUES(1,'local-only-secret'); UPDATE sqlite_sequence SET seq=950000 WHERE name='sales_rep_salary_history'");}
  finally{extra.close();}
  const sourceHash=native.hashFile(source.sourceDatabasePath),descriptor={...source.backup,sourceDatabasePath:source.sourceDatabasePath,sourceDatabaseHash:sourceHash};
  const readFile=fs.readFileSync,load=Module._load;
  fs.readFileSync=function(file,...args){const value=String(file);if(/\.sqlite(?:$|[.-])/.test(path.basename(value)) || path.resolve(value)===path.resolve(descriptor.path))throw new Error('File migration must not read whole source JSON/SQLite images.');return readFile.call(this,file,...args);};
  Module._load=function(request,...args){if(String(request).includes('sqljs/node_modules/sql.js'))throw new Error('File migration must not instantiate SQL.js.');return load.call(this,request,...args);};
  let candidate;
  try{
    const prepare=require('../src/store/money-candidate').prepareMoneyCandidate;
    const unresolved=await prepare(descriptor,{sourceDatabasePath:descriptor.sourceDatabasePath,sourceDatabaseHash:sourceHash,currencyResolutions:{}});
    assert.equal(unresolved.canConvert,false);assert.equal(unresolved.state,'review-required');assert.equal(unresolved.candidatePath,undefined);
    const resolutions=Object.fromEntries(unresolved.issues.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED'&&issue.table&&issue.id!=null).map(issue=>[issue.table+':'+issue.id,'USD']));
    candidate=await prepare(descriptor,{sourceDatabasePath:descriptor.sourceDatabasePath,sourceDatabaseHash:sourceHash,currencyResolutions:resolutions});
    assert(candidate.canConvert);assert.equal(candidate.sourceAmountFormatVersion,1);assert.equal(candidate.sourceSchemaVersion,17);assert.equal(candidate.targetSchemaVersion,19);
    assert.equal(candidate.preservesLocalDatabaseState,true);assert.equal(native.hashFile(descriptor.sourceDatabasePath),sourceHash);
    const db=native.openNativeDatabase(candidate.candidatePath);
    try{
      assert.equal(native.scalar(db,'SELECT MAX(version) FROM schema_migrations'),19);
      assert.equal(native.scalar(db,'SELECT amount FROM order_payment'),1200);
      assert.equal(native.scalar(db,'SELECT order_amount FROM sales_order'),2400);
      assert.equal(native.scalar(db,'SELECT stock FROM goods'),8);
      assert.equal(native.scalar(db,'SELECT value FROM local_file_candidate_secret'),'local-only-secret');
      assert.equal(native.scalar(db,"SELECT seq FROM sqlite_sequence WHERE name='sales_rep_salary_history'"),950000);
      assert.equal(native.scalar(db,"SELECT value FROM app_meta WHERE key='app_state_snapshot_dirty'"),'1');
      assert.throws(()=>db.run('UPDATE goods SET stock=stock+1'),/MONEY_MAINTENANCE_WRITE_BLOCKED/);
      assert.throws(()=>db.run('INSERT INTO schema_migrations(version) VALUES(17)'),/view/);
    }finally{db.close();}
  }finally{fs.readFileSync=readFile;Module._load=load;}
  const index=await backup.openSnapshotFile(candidate.candidateBackupPath,{workDirectory:f.root}),db=native.openImmutableDatabase(candidate.candidatePath);
  try{await backup.verifySnapshotFile(index,db,{workDirectory:f.root});assert.equal(index.page('/snapshot/data/orders',{limit:1}).rows[0].orderAmount,2400);}
  finally{index.close({remove:true});db.close();}
  console.log('MONEY_CANDIDATE_FILE_TEST_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
