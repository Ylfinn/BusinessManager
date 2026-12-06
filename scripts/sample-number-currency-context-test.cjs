'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),cp=require('node:child_process');
function repositoryRoot(){let current=__dirname;for(;;){if(fs.existsSync(path.join(current,'scripts/facade-worker-fixture.cjs')))return current;const parent=path.dirname(current);if(parent===current)throw new Error('BusinessManager repository not found');current=parent;}}
const repository=repositoryRoot(),helper=require(path.join(repository,'scripts/store-source-fixture.cjs'));
async function runTest({engine='builtin',currency='USD',adapterModule}={}){
 const record={name:'sample-number-currency-context',engine,currency,directory:helper.fixtureDirectory('sample-number-context'),gui:false,network:false,checks:[]};let f,failure;
 const stability=helper.captureStability(['src/store.js','src/store/business-currency-lock.js','src/shared/mobile-order.js','src/store/money-runtime.js'],[__filename,path.join(repository,'scripts/store-source-fixture.cjs'),path.join(repository,'scripts/facade-worker-fixture.cjs'),path.join(repository,'scripts/fixtures/scale-native-ledger.cjs')]);
 try{
  assert(['USD','NGN'].includes(currency));f=await require(path.join(repository,'scripts/facade-worker-fixture.cjs')).createFixture({engine,money2:true,...(adapterModule?{adapterModule}:{})});record.directory=f.directory;record.sourceSha256=f.sourceSha256;
  const currencyConfig=f.runtime.configs.find(row=>row.code==='currency_code');if(currencyConfig.value!==currency)await f.mutate('desktop-system-record-save',{...currencyConfig,entity:'configs',value:currency});
  await f.mutate('desktop-sales-rep-save',{name:'Sample currency rep',baseSalary:'0',commissionRate:0});
  await f.mutate('desktop-customer-save',{name:'Sample currency buyer',salesRep:'Sample currency rep',returnBalance:'0',commissionBalance:'0'});
  const category=await f.mutate('desktop-goods-category-save',{name:'Sample currency catalog'});
  const price=currency==='USD'?'100.00':'100',goods=await f.mutate('desktop-goods-save',{categoryId:category.id,name:'Sample currency item',size:'12',color:'NATURE',originalPrice:price,stock:10});
  const base={customer:'Sample currency buyer',salesRep:'Sample currency rep',owner:'private fixture',items:[{goodsId:goods.id,size:'12',color:'NATURE',unitPrice:price,quantity:1}]};
  const numbered=await f.mutate('desktop-sample-save',base),identified=await f.mutate('desktop-sample-save',base);
  const snapshot=id=>{const row=JSON.parse(f.rows('SELECT payload_json FROM sample_record WHERE id=?',[id])[0].payload_json);return {id:row.id,sampleNo:row.sampleNo,date:row.date,currencyCode:row.currencyCode,amountFormatVersion:row.amountFormatVersion,quantity:row.quantity,stockDeducted:row.stockDeducted,items:row.items};};
  const numberedId=numbered.row.id,identifiedId=identified.row.id,beforeNumbered=snapshot(numberedId),beforeIdentified=snapshot(identifiedId);assert.equal(beforeNumbered.currencyCode,currency);assert.equal(beforeNumbered.items[0].unitPrice,10000);assert.equal(beforeNumbered.items[0].amount,10000);
  const nextCompany=currency==='USD'?'NGN':'USD';
  await assert.rejects(f.mutate('desktop-system-record-save',{...currencyConfig,entity:'configs',value:nextCompany}),{code:'BUSINESS_CURRENCY_LOCKED'});
  const history=f.books(['sample_record','stock_history','goods','audit_log','business_no_counter']),closed=await f.store.closeStoreWorkers();
  assert.equal(closed.closed,true);assert.equal(closed.acknowledged.length,3);assert.deepEqual(closed.unknownOperations,[]);
  require(path.join(repository,'scripts/fixtures/scale-native-ledger.cjs')).setHistoricalFixtureCurrency(f.file,nextCompany);
  await f.store.startStoreWorkers();
  assert.deepEqual(f.books(['sample_record','stock_history','goods','audit_log','business_no_counter']),history);
  record.historicalCurrencyContext={normalSwitchRejected:true,closedWorkers:3,historyPreserved:true};
  const unchanged=()=>f.books(['goods','stock_history']),beforeUnchanged=unchanged(),counterValues=()=>f.rows('SELECT counter_key,prefix,business_date,max_no FROM business_no_counter ORDER BY counter_key'),beforeCounters=counterValues();
  const count=table=>Number(f.rows('SELECT COUNT(*) AS count FROM '+table)[0].count),beforeAudit=count('audit_log'),beforeReceipts=count('local_mutation_receipt'),revision=()=>Number(f.rows("SELECT value FROM app_meta WHERE key='mutation_revision'")[0].value),beforeRevision=revision();
  const byId=await f.mutate('desktop-sample-save',{...base,id:identifiedId,sampleNo:beforeIdentified.sampleNo,remark:'ID edit control'});
  assert.equal(byId.created,false);assert.deepEqual(snapshot(identifiedId),beforeIdentified);record.checks.push({name:'ID edit preserves '+currency+' currency, date, exact prices/amounts and product snapshot after company switch',passed:true});
  const byNumber=await f.mutate('desktop-sample-save',{...base,sampleNo:beforeNumbered.sampleNo,remark:'Number edit control'});
  assert.equal(byNumber.created,false);assert.deepEqual(snapshot(numberedId),beforeNumbered);record.checks.push({name:'Business-number edit preserves the same historical '+currency+' snapshot as the ID path',passed:true});
  assert.deepEqual(unchanged(),beforeUnchanged);assert.deepEqual(counterValues(),beforeCounters);assert.equal(count('audit_log'),beforeAudit+2);assert.equal(count('local_mutation_receipt'),beforeReceipts+2);assert.equal(revision(),beforeRevision+2);record.checks.push({name:'Both note edits keep stock/history/number high-water and commit one audit/receipt/revision each',passed:true});
  const booksBeforeMismatch=f.books(['sample_record','goods','stock_history','audit_log','business_no_counter','local_mutation_receipt']),revisionBeforeMismatch=revision();let mismatch;
  try{await f.mutate('desktop-sample-save',{...base,id:identifiedId,sampleNo:beforeNumbered.sampleNo,remark:'Mismatched identity must not commit'});}catch(error){mismatch=error;}
  assert(mismatch);assert.deepEqual(f.books(['sample_record','goods','stock_history','audit_log','business_no_counter','local_mutation_receipt']),booksBeforeMismatch);assert.equal(revision(),revisionBeforeMismatch);record.checks.push({name:'Conflicting id/business-number identity still rejects and rolls back all scoped records',passed:true});
  const currentPrice=nextCompany==='USD'?'100.00':'100';
  const currentGoods=await f.mutate('desktop-goods-save',{categoryId:category.id,name:'New company currency item',size:'14',color:'NATURE',originalPrice:currentPrice,stock:3});
  const previewNumber='SP-20990101-99999',newBase={...base,items:[{goodsId:currentGoods.id,size:'14',color:'NATURE',unitPrice:currentPrice,quantity:1}]};
  const newDocument=await f.mutate('desktop-sample-save',{...newBase,remark:'New sample under current company currency'});
  assert.equal(newDocument.created,true);const fresh=snapshot(newDocument.row.id);
  assert.equal(fresh.currencyCode,nextCompany);assert.equal(fresh.items[0].unitPrice,10000);assert.equal(fresh.items[0].amount,10000);assert.notEqual(fresh.sampleNo,previewNumber);
  record.checks.push({name:'A new sample without a persisted identity uses company currency and reserves only the final saved number',passed:true});
  const beforeMissing=f.books(['sample_record','goods','stock_history','audit_log','business_no_counter','local_mutation_receipt']),beforeMissingRevision=revision();
  for(const identity of [{id:987654321},{sampleNo:previewNumber}]){let missing;
   try{await f.mutate('desktop-sample-save',{...newBase,...identity});}catch(error){missing=error;}
   assert(missing);assert.deepEqual(f.books(['sample_record','goods','stock_history','audit_log','business_no_counter','local_mutation_receipt']),beforeMissing);assert.equal(revision(),beforeMissingRevision);
  }
  record.checks.push({name:'A missing persisted id or number still rejects without records, stock, audit, receipt, revision or number occupation',passed:true});
  record.candidateEvents=f.backupEvents().filter(event=>event.phase==='candidate-source');record.assertionsCompleted=true;
 }catch(error){failure=error;}finally{await helper.finalize(record,failure,()=>f?.close(),stability);}
}
module.exports={runTest,repository};
if(require.main===module){const engine=process.argv.find(arg=>arg.startsWith('--engine='))?.slice(9)||'builtin',currency=process.argv.find(arg=>arg.startsWith('--currency='))?.slice(11)||'USD';
 if(engine==='native'&&!process.versions.electron){const result=cp.spawnSync(require(path.join(repository,'vendor/test-runner/node_modules/electron')),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:45000});process.exit(result.status??1);}
 runTest({engine,currency}).catch(error=>helper.failEarly(error,'sample-number-currency-context'));
}


