'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const backup=require('../src/store/business-backup'),native=require('../src/store/backup-native'),stream=require('../src/store/backup-stream');
const planner=require('../src/store/money-migration-file');
const modulePath=path.resolve(__dirname,'../src/store/money-migration.js'),old=new Module(modulePath,module);old.filename=modulePath;old.paths=Module._nodeModulePaths(path.dirname(modulePath));old._compile(fs.readFileSync(path.join(__dirname,'fixtures/money-migration-before-file.cjs'),'utf8'),modulePath);
(async()=>{
  let captured;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',beforeMigration:async store=>{
    const act=(name,value)=>store.mutateActionInDatabase(name,{...value,actor:'admin'});
    await act('desktop-sales-rep-save',{name:'Plan rep',baseSalary:120,commissionRate:0});
    await act('desktop-customer-save',{name:'Plan buyer',salesRep:'Plan rep',returnBalance:0,commissionBalance:0});
    const category=await act('desktop-goods-category-save',{name:'Plan goods'}),goods=await act('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:12,stock:10});
    const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Plan buyer',items:[{goodsId:goods.id,quantity:2}],actor:'admin'})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:12,collection:true,actor:'admin'});
    captured=await store.captureMoneyMigrationSource({fileMode:true});return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
  }});
  assert.equal(captured.backup.kind,'business-backup-file');
  const source=JSON.parse(fs.readFileSync(captured.backup.path,'utf8')),index=await backup.openSnapshotFile(captured.backup.path,{workDirectory:f.root});
  const db=native.openNativeDatabase(captured.sourceDatabasePath,{readonly:true});
  const initial=old.exports.planMoneyMigration(source,{currencyResolutions:{}});
  const choices=Object.fromEntries(initial.issues.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED'&&issue.table&&issue.id!=null).map(issue=>[issue.table+':'+issue.id,'USD']));
  let ordinal=0,firstFile,lastFile;
  try{
    for(const options of [{currencyResolutions:{}},{confirmSingleCurrencyLegacy:true},{currencyResolutions:choices}]){
      const expected=old.exports.planMoneyMigration(source,options),reviewPath=path.join(f.root,'review-'+(++ordinal)+'.sqlite');
      const plan=await planner.createMoneyMigrationFilePlan(index,db,{reviewPath,workDirectory:f.root,migrationOptions:options,keepContext:true});
      firstFile ||= reviewPath;lastFile=reviewPath;
      try{
        assert.equal(plan.summary.canConvert,expected.canConvert);assert.equal(plan.summary.fingerprint,expected.fingerprint);
        assert.deepEqual(plan.summary.totals,expected.totals);assert.deepEqual(plan.summary.counts,expected.counts);
        const review=native.openNativeDatabase(reviewPath,{readonly:true});
        try{assert.deepEqual([...review.iterate('SELECT detail_json FROM migration_issue ORDER BY sequence')].map(row=>JSON.parse(row.detail_json)),expected.issues);}
        finally{review.close();}
        if(expected.canConvert){
          const tables=Object.assign({},...Object.values(expected.proposedBackup.snapshot.modules).map(module=>module.tables));
          const metadata=require('../src/store/money-migration').migrationMetadata();
          for(const table of Object.keys(metadata.sqlFields)){
            if(metadata.derivedTables.includes(table))continue;
            let position=0;for(const row of plan.state.tables[table] || []){
              assert.deepEqual(plan.context.convertTableRow(table,row,position,structuredClone(row),{collectTotals:false}),tables[table][position],table);position++;
            }
          }
          for(const [collection]of Object.entries(metadata.collections)){
            let position=0;for(const row of plan.data[collection] || [])assert.deepEqual(plan.context.convertDataRecord(collection,row),expected.proposedBackup.snapshot.data[collection][position++],collection);
          }
        }
      }finally{plan.close();}
    }
    assert.equal(planner.readMoneyReviewPage(lastFile,firstFile).canConvert,true);
    const originalReviewHash=native.hashFile(firstFile);
    await assert.rejects(planner.createMoneyMigrationFilePlan(index,db,{reviewPath:firstFile,workDirectory:f.root,migrationOptions:{currencyResolutions:{}}}),{code:'EEXIST'});
    assert.equal(native.hashFile(firstFile),originalReviewHash,'A rejected reused review path must not delete prior evidence.');
    planner.assertAllowedResolutions(firstFile,choices);assert.throws(()=>planner.assertAllowedResolutions(firstFile,{'sales_order:forged':'USD'}),/只能确认/);
    const again=await planner.createMoneyMigrationFilePlan(index,db,{reviewPath:path.join(f.root,'updated.sqlite'),previousReviewPath:firstFile,resolutions:choices,workDirectory:f.root,migrationOptions:{currencyResolutions:{}}});
    assert.equal(again.summary.fingerprint,old.exports.planMoneyMigration(source,{currencyResolutions:choices}).fingerprint);
    assert.deepEqual(planner.readCurrencyResolutions(again.reviewPath).values,choices);
    console.log('MONEY_MIGRATION_FILE_PLAN_TEST_PASS');
  }finally{index.close({remove:true});db.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
