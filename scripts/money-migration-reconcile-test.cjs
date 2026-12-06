'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createReconciledSource}=require('../src/store/money-migration-reconcile');
const validation=require('../src/store/backup-validation-store'),native=require('../src/store/backup-native');
const engine=require('../src/store/money-migration'),{checksum}=require('../src/store/business-backup');
const clone=value=>JSON.parse(JSON.stringify(value));
const payload=row=>JSON.parse(row.payload_json);
const stored=(row,value)=>({...row,payload_json:JSON.stringify(value)});
function fixture(){
  const allocation={orderLineId:'line-1',goodsId:1,paymentAmount:100,commissionBase:100,customerCommissionRate:0.05,commissionAmount:5,commissionEarned:8,commissionDeferred:3};
  const payment={time:'2026-01-01T12:00:00Z',amount:100,method:'cash',source:'collection',customerId:1,customerCommissionRate:0.05,
    commissionEarned:8,commissionDeferred:3,allocations:[clone(allocation)],paymentTenders:[]};
  const item={goodsId:1,lineId:'line-1',quantity:1,unitPrice:100,amount:100};
  const order={id:1,orderNo:'SO-1',customerId:1,quantity:1,orderAmount:100,payableAmount:100,paidAmount:100,arrearsAmount:0,items:[item],paymentRecords:[clone(payment)]};
  const tables={
    sales_order:[stored({id:1,order_no:'SO-1',customer_id:1,quantity:1,order_amount:100,payable_amount:100,paid_amount:100,arrears_amount:0},order)],
    sales_order_item:[stored({id:2,order_id:1,order_no:'SO-1',line_index:0,line_id:'line-1',goods_id:1,quantity:1,unit_price:100,amount:100},item)],
    order_payment:[stored({id:3,order_id:1,order_no:'SO-1',customer_id:1,pay_time:payment.time,method:'cash',source:'collection',customer_commission_rate:0.05,amount:100,
      commission_earned:10,commission_deferred:4,recorded_action:1},{...payment,recordedAction:true})],
    order_payment_item_allocation:[stored({id:4,payment_id:3,order_id:1,order_no:'SO-1',order_line_id:'line-1',goods_id:1,payment_amount:100,
      customer_commission_rate:0.05,commission_base:100,commission_amount:5,commission_earned:10,commission_deferred:4},allocation)],
    order_payment_tender:[],return_order:[],return_order_item:[],goods:[],customer:[],sales_representative:[],goods_price_history:[],financial_adjustment:[]
  };
  return {tables,snapshot:{checksum:'sealed-source-checksum',data:{orders:[clone(order)],returns:[],goods:[],customers:[],salesReps:[],goodsPriceHistory:[],financialAdjustments:[],sampleRecords:[],inventoryMoves:[]}}};
}
function assertRebuilt(source,view){
  const payment=view.normalizeRow('order_payment',source.tables.order_payment[0]);
  assert.equal(payload(payment).commissionEarned,10);assert.equal(payload(payment).commissionDeferred,4);
  assert.equal(payload(payment).allocations[0].commissionEarned,10);assert.equal(payload(payment).allocations[0].commissionDeferred,4);
  const order=view.normalizeRow('sales_order',source.tables.sales_order[0]);
  assert.deepEqual(payload(order).paymentRecords[0],payload(payment));
  const data=view.normalizeDataRecord('orders',source.snapshot.data.orders[0]);
  assert.deepEqual(data.paymentRecords[0],payload(payment));
  assert.equal(data.orderAmount,100);assert.equal(data.paidAmount,100);assert.equal(source.snapshot.checksum,view.snapshot.checksum);
  assert.equal(payment.commission_earned,source.tables.order_payment[0].commission_earned);
  assert.equal(payment.customer_commission_rate,source.tables.order_payment[0].customer_commission_rate);
  assert.equal(payment.payload_json,view.normalizeRow('order_payment',payment).payload_json,'Rebuilding the same candidate row is idempotent');
}
function backupFixture(source){
  const tables=clone(source.tables),data=clone(source.snapshot.data);
  tables.system_config=[{id:1,code:'currency_code',value:'NGN'}];data.configs=[{code:'currency_code',value:'NGN'}];
  const module={version:1,tables,counts:Object.fromEntries(Object.entries(tables).map(([table,rows])=>[table,rows.length])),checksum:checksum(tables)};
  const snapshot={version:1,meta:{},data,modules:{business:module}};snapshot.checksum=checksum(snapshot);
  return {schemaVersion:7,snapshot};
}
async function indexedReview(file,snapshot,workDirectory){
  fs.mkdirSync(workDirectory);
  const {Worker}=require('node:worker_threads');
  const worker=new Worker(`
    'use strict';
    const {parentPort,workerData}=require('node:worker_threads');
    const path=require('node:path'),native=require(path.join(workerData.repository,'src/store/backup-native')),
      validation=require(path.join(workerData.repository,'src/store/backup-validation-store')),
      engine=require(path.join(workerData.repository,'src/store/money-migration'));
    let db,state,result;
    try{
      db=native.openNativeDatabase(workerData.file,{readonly:true});
      const plans=['SELECT * FROM order_payment WHERE order_id=? ORDER BY rowid',
        'SELECT * FROM order_payment_item_allocation WHERE payment_id=? ORDER BY rowid']
        .map(sql=>native.sqlRows(db,'EXPLAIN QUERY PLAN '+sql,[1]).map(row=>row.detail));
      if(plans.some(plan=>!plan.some(detail=>/\\bSEARCH\\b/.test(detail))))throw Error('Regression fixture must use indexed FK group iterators');
      state=validation.createValidationTables(db,{workDirectory:workerData.workDirectory});
      const context=engine.createMoneyMigrationContext(workerData.snapshot,state.tables,{confirmSingleCurrencyLegacy:true,rebuildCompatibilitySnapshots:true});
      context.verifyReturnCurrencies();
      const metadata=engine.migrationMetadata();
      for(const table of Object.keys(metadata.sqlFields)){
        if(metadata.derivedTables.includes(table))continue;
        let index=0;for(const row of state.tables[table]||[])context.convertTableRow(table,row,index++);
      }
      for(const collection of Object.keys(metadata.collections))for(const record of workerData.snapshot.data[collection]||[])context.convertDataRecord(collection,record);
      context.finalizeReview();
      result={ok:true,issues:context.issues.map(issue=>issue.code),reconciliation:context.reconciliationSummary(),plans};
    }catch(error){result={ok:false,message:error.stack||String(error)};}
    finally{try{state?.close();}finally{db?.close();}}
    parentPort.postMessage(result);parentPort.close();
  `,{eval:true,workerData:{repository:path.resolve(__dirname,'..'),file,snapshot,workDirectory}});
  return new Promise((resolve,reject)=>{
    let response,error,timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;worker.terminate().catch(failure=>{error=failure;});},10000);
    worker.on('message',value=>{response=value;});worker.once('error',value=>{error=value;});
    worker.once('exit',code=>{
      clearTimeout(timer);
      if(timedOut)return reject(new Error('Indexed reconciliation exceeded 10 seconds; a normalization callback may have restarted its active FK iterator'));
      if(error)return reject(error);
      if(code!==0||!response?.ok)return reject(new Error(response?.message||'Indexed review worker did not complete: '+code));
      resolve(response);
    });
  });
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-migration-reconcile-'));
let opened,validationState;
(async()=>{
try{
  const source=fixture(),before=JSON.stringify(source);
  const disabled=createReconciledSource(source.snapshot,source.tables);
  assert.strictEqual(disabled.snapshot,source.snapshot);assert.strictEqual(disabled.tables,source.tables);
  assert.strictEqual(disabled.normalizeRow('order_payment',source.tables.order_payment[0]),source.tables.order_payment[0]);
  assert.strictEqual(disabled.normalizeDataRecord('orders',source.snapshot.data.orders[0]),source.snapshot.data.orders[0]);
  assert.equal(disabled.summary().changeCount,0);
  const preview=disabled.inspect();assert(preview.changeCount>0);assert.equal(JSON.stringify(source),before,'Preview must not write source objects');
  const active=createReconciledSource(source.snapshot,source.tables,{enabled:true});
  assertRebuilt(source,active);const summary=active.inspect();
  assert.equal(summary.blockedCount,0);assert(summary.changeCount>0);assert(summary.evidence.length<=50);
  const repeated=active.inspect();assert.deepEqual(repeated,summary,'Repeated scans must not duplicate audit proposals');
  assert.equal(JSON.stringify(source),before,'Confirmed view must still leave the sealed source unchanged');
  const reordered=fixture(),sqlPayment=payload(reordered.tables.order_payment[0]),parentOrder=payload(reordered.tables.sales_order[0]);
  sqlPayment.commissionCalculation={ruleVersionId:7,coverage:{previousLines:[],nextLines:[{orderLineId:'line-1',amount:100,rateScale:5000000}]},fulfillment:{total:10,deferred:4}};
  parentOrder.paymentRecords[0].commissionCalculation={fulfillment:{deferred:4,total:10},coverage:{nextLines:[{rateScale:5000000,amount:100,orderLineId:'line-1'}],previousLines:[]},ruleVersionId:7};
  reordered.tables.order_payment[0].payload_json=JSON.stringify(sqlPayment);reordered.tables.sales_order[0].payload_json=JSON.stringify(parentOrder);
  reordered.snapshot.data.orders[0]=clone(parentOrder);
  const keyOrder=createReconciledSource(reordered.snapshot,reordered.tables,{enabled:true});
  assert.equal(keyOrder.inspect().blockedCount,0,'Canonical object-key ordering must not create a protected-history conflict');
  assert.equal(payload(keyOrder.normalizeRow('sales_order',reordered.tables.sales_order[0])).paymentRecords[0].commissionEarned,10);
  const unknownNested=clone(reordered),different=payload(unknownNested.tables.order_payment[0]);
  different.commissionCalculation.coverage.nextLines[0].unregisteredBasis=42;
  unknownNested.tables.order_payment[0].payload_json=JSON.stringify(different);
  const protectedNested=createReconciledSource(unknownNested.snapshot,unknownNested.tables,{enabled:true});
  assert(protectedNested.inspect().blockedCount>0,'A real unknown nested metadata difference must not be treated as key reordering');
  const changedNested=clone(reordered),changed=payload(changedNested.tables.order_payment[0]);
  changed.commissionCalculation.coverage.nextLines[0].rateScale=999;
  changedNested.tables.order_payment[0].payload_json=JSON.stringify(changed);
  assert(createReconciledSource(changedNested.snapshot,changedNested.tables,{enabled:true}).inspect().blockedCount>0,'Nested rate differences remain protected');
  for(const [column,property,value]of [['customer_id','customerId',2],['customer_commission_rate','customerCommissionRate',0.25],['currency_code','currencyCode','USD']]){
    const bad=fixture(),row=bad.tables.order_payment[0],saved=payload(row);saved[property]=value;row.payload_json=JSON.stringify(saved);
    if(column==='currency_code')row.currency_code='NGN';
    const refused=createReconciledSource(bad.snapshot,bad.tables,{enabled:true}),result=refused.normalizeRow('order_payment',row);
    assert.equal(payload(result).commissionEarned,8,'Identity, historical-rate or currency conflicts must not be absorbed by a monetary rebuild');
    assert(refused.inspect().blockedCount>0);
  }
  const ambiguous=fixture(),copy=clone(ambiguous.tables.order_payment[0]);copy.id=30;
  ambiguous.tables.order_payment.push(copy);const order=payload(ambiguous.tables.sales_order[0]);order.paymentRecords.push(clone(order.paymentRecords[0]));
  ambiguous.tables.sales_order[0].payload_json=JSON.stringify(order);
  const noGuess=createReconciledSource(ambiguous.snapshot,ambiguous.tables,{enabled:true}).normalizeRow('sales_order',ambiguous.tables.sales_order[0]);
  assert.equal(payload(noGuess).paymentRecords[0].commissionEarned,8,'Two identical event identities must not be matched by amount or array position');
  const precise=fixture();precise.tables.goods=[stored({id:1,price:'900719925474099100.25'},{id:1,price:'900719925474099100.24',unregisteredMoneyAmount:999})];
  const exact=createReconciledSource(precise.snapshot,precise.tables,{enabled:true}).normalizeRow('goods',precise.tables.goods[0]);
  assert.equal(payload(exact).price,'900719925474099100.25');assert.equal(payload(exact).unregisteredMoneyAmount,999,'Unknown amount-like fields cannot be erased');
  const retired=fixture(),returnItem={goodsId:5,quantity:1,unitPrice:100,amount:100,sourceOrderLineId:'old-line',originalCommissionEarned:570,
    commissionReversal:570,commissionSnapshot:{migrated:true,ruleVersionId:1,rateScale:5000000,originalCommissionEarned:570}};
  retired.tables.return_order=[stored({id:9,return_no:'RT-9',quantity:1,commission_rule_version_id:1,deduction_amount:100},
    {id:9,returnNo:'RT-9',quantity:1,deductionAmount:100,items:[returnItem]})];
  const childCopy={goodsId:5,quantity:1,unitPrice:100,amount:100,sourceOrderLineId:'old-line',originalCommissionEarned:570,commissionReversal:570};
  retired.tables.return_order_item=[stored({id:91,return_id:9,return_no:'RT-9',line_index:0,goods_id:null,quantity:1,unit_price:100,amount:100,
    source_order_line_id:'old-line',original_commission_earned:0,commission_reversal:570,commission_rule_version_id:1,commission_rate_scale:5000000,
    commission_snapshot_json:JSON.stringify({migrated:1,ruleVersionId:1})},childCopy)];
  retired.snapshot.data.returns=[payload(retired.tables.return_order[0])];
  const legacy=createReconciledSource(retired.snapshot,retired.tables,{enabled:true});
  const returnChild=payload(legacy.normalizeRow('return_order_item',retired.tables.return_order_item[0]));
  const returnParent=payload(legacy.normalizeRow('return_order',retired.tables.return_order[0]));
  assert.equal(returnChild.originalCommissionEarned,0);assert.equal(returnChild.commissionSnapshot.originalCommissionEarned,0);
  assert.equal(returnParent.items[0].originalCommissionEarned,0);assert.equal(returnParent.items[0].commissionSnapshot.originalCommissionEarned,0);
  assert.equal(returnChild.commissionSnapshot.rateScale,5000000);assert.equal(returnChild.commissionSnapshot.ruleVersionId,1);
  assert.equal(retired.tables.return_order_item[0].goods_id,null,'Retired catalog links must not be recreated');
  const conflicted=clone(retired),badItem=payload(conflicted.tables.return_order[0]);badItem.items[0].commissionSnapshot.rateScale=999;
  conflicted.tables.return_order[0].payload_json=JSON.stringify(badItem);
  const snapshotConflict=createReconciledSource(conflicted.snapshot,conflicted.tables,{enabled:true});
  const blockedSnapshot=snapshotConflict.normalizeRow('return_order_item',conflicted.tables.return_order_item[0]);
  assert.equal(payload(blockedSnapshot).commissionSnapshot,undefined,'Conflicting historical rate evidence cannot populate a missing child snapshot');
  assert(snapshotConflict.inspect().blockedCount>0,'Nested historical-rate conflicts must be reported even when old generic money checks ignore rateScale');
  const migrated=engine.planMoneyMigration(backupFixture(retired),{confirmSingleCurrencyLegacy:true,rebuildCompatibilitySnapshots:true});
  assert.equal(migrated.canConvert,true,JSON.stringify(migrated.issues));
  for(const [field,value]of [['unregisteredBonusAmount',99],['customerCommissionRate',0.25],['currencyCode','USD'],['goodsId',999]]) {
    const nested=fixture(),order=payload(nested.tables.sales_order[0]);
    order.paymentRecords[0].allocations[0][field]=value;
    nested.tables.sales_order[0].payload_json=JSON.stringify(order);
    nested.snapshot.data.orders[0]=clone(order);
    const original=backupFixture(nested),unchanged=JSON.stringify(original);
    const strict=engine.planMoneyMigration(original,{confirmSingleCurrencyLegacy:true});
    assert.equal(strict.canConvert,false,field+' ancestor-only conflict must exist before rebuilding');
    const rebuilt=engine.planMoneyMigration(original,{confirmSingleCurrencyLegacy:true,rebuildCompatibilitySnapshots:true});
    assert.equal(rebuilt.canConvert,false,field+' ancestor-only conflict must not disappear when merging canonical nested arrays');
    assert.equal(rebuilt.proposedBackup,null);
    assert.equal(JSON.stringify(original),unchanged,field+' refusal must retain every sealed source field');
    const view=createReconciledSource(nested.snapshot,nested.tables,{enabled:true});
    const parent=payload(view.normalizeRow('sales_order',nested.tables.sales_order[0]));
    assert.equal(parent.paymentRecords[0].allocations[0][field],value,field+' must not be silently overwritten or discarded');
  }
  const grandparent=fixture(),ancestor=payload(grandparent.tables.sales_order[0]);
  ancestor.paymentRecords[0].allocations[0].commissionRuleVersionId=7;
  ancestor.paymentRecords[0].allocations[0].commissionRateScale=5000000;
  grandparent.tables.sales_order[0].payload_json=JSON.stringify(ancestor);
  grandparent.snapshot.data.orders[0]=clone(ancestor);
  grandparent.tables.order_payment_item_allocation[0].commission_rule_version_id=7;
  grandparent.tables.order_payment_item_allocation[0].commission_rate_scale=5000000;
  const oldAllocation=payload(grandparent.tables.order_payment_item_allocation[0]);
  delete oldAllocation.commissionEarned;delete oldAllocation.commissionDeferred;
  grandparent.tables.order_payment_item_allocation[0].payload_json=JSON.stringify(oldAllocation);
  const oldPayment=payload(grandparent.tables.order_payment[0]);
  delete oldPayment.allocations[0].commissionEarned;delete oldPayment.allocations[0].commissionDeferred;
  grandparent.tables.order_payment[0].payload_json=JSON.stringify(oldPayment);
  const retained=createReconciledSource(grandparent.snapshot,grandparent.tables,{enabled:true});
  const retainedAllocation=payload(retained.normalizeRow('order_payment_item_allocation',grandparent.tables.order_payment_item_allocation[0]));
  assert.equal(retainedAllocation.commissionRuleVersionId,7);assert.equal(retainedAllocation.commissionRateScale,5000000);
  assert.equal(retainedAllocation.commissionEarned,10);assert.equal(retainedAllocation.commissionDeferred,4);
  assert.equal(engine.planMoneyMigration(backupFixture(grandparent),{confirmSingleCurrencyLegacy:true,rebuildCompatibilitySnapshots:true}).canConvert,true,
    'SQL-backed metadata saved only in a unique ancestor copy must be retained, not dropped or treated as an unresolved conflict');
  for(const [label,source]of [['nested-rate',conflicted],['currency',(()=>{const value=fixture(),row=value.tables.order_payment[0],saved=payload(row);row.currency_code='NGN';saved.currencyCode='USD';row.payload_json=JSON.stringify(saved);return value;})()]]){
    const original=backupFixture(source),unchanged=JSON.stringify(original);
    const result=engine.planMoneyMigration(original,{confirmSingleCurrencyLegacy:true,rebuildCompatibilitySnapshots:true});
    assert.equal(result.canConvert,false,label+' conflicts must block the integrated migration plan');
    assert.equal(result.proposedBackup,null);assert(result.issues.some(issue=>issue.code==='MONEY_RECONCILIATION_REVIEW_REQUIRED'),label);
    assert.equal(JSON.stringify(original),unchanged,'Integrated refusal must preserve source evidence');
  }

  const dbFile=path.join(root,'source.sqlite');opened=native.openNativeDatabase(dbFile);
  for(const [table,rows]of Object.entries(source.tables)){
    if(!rows.length)continue;const keys=Object.keys(rows[0]);
    opened.run('CREATE TABLE '+native.quoted(table)+'('+keys.map(key=>native.quoted(key)+(key==='id'?' INTEGER PRIMARY KEY':typeof rows[0][key]==='number'?' NUMERIC':' TEXT')).join(',')+')');
    const insert=opened.native.prepare('INSERT INTO '+native.quoted(table)+'('+keys.map(native.quoted).join(',')+') VALUES('+keys.map(()=>'?').join(',')+')');
    for(const row of rows)insert.run(...keys.map(key=>row[key]));
  }
  opened.run('CREATE INDEX payment_owner ON order_payment(order_id); CREATE INDEX allocation_owner ON order_payment_item_allocation(payment_id); CREATE INDEX item_owner ON sales_order_item(order_id)');
  validationState=validation.createValidationTables(opened,{workDirectory:root});
  let reads=0;const observed={...validationState.tables};Object.defineProperty(observed,validation.CONTEXT,{value:validationState.context});
  const original=observed.order_payment;observed.order_payment=new validation.Rows(function*(){for(const row of original){reads++;yield row;}},()=>original.length);
  const disk=createReconciledSource(source.snapshot,observed,{enabled:true});assert.equal(reads,0,'Construction must not materialize a business table');
  assertRebuilt({...source,tables:source.tables},disk);assert.equal(reads,0,'A single document uses indexed lookups instead of scanning all payments');
  assert(disk.inspect().changeCount>0);assert.equal(reads,1,'Full inspection streams each source table only once');
  validationState.close();validationState=null;opened.close();opened=null;
  const sourceHash=require('node:crypto').createHash('sha256').update(fs.readFileSync(dbFile)).digest('hex');
  const indexed=await indexedReview(dbFile,backupFixture(source).snapshot,path.join(root,'indexed-good'));
  assert.deepEqual(indexed.issues,[],'Indexed FK normalization must finish and produce the same valid plan as in-memory review');
  assert(indexed.reconciliation.changeCount>0);assert.equal(indexed.reconciliation.blockedCount,0);
  const indexedBad=backupFixture(source).snapshot;
  indexedBad.data.orders[0].paymentRecords[0].allocations[0].customerCommissionRate=0.25;
  const rejected=await indexedReview(dbFile,indexedBad,path.join(root,'indexed-bad'));
  assert(rejected.issues.includes('MONEY_RECONCILIATION_REVIEW_REQUIRED'),'Indexed review must preserve nested historical-rate blockers');
  assert(rejected.reconciliation.blockedCount>0);
  assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(dbFile)).digest('hex'),sourceHash,'Indexed worker review must not change its source SQLite file');
  console.log('MONEY_MIGRATION_RECONCILE_PASS (explicit candidate view, SQL authority, precise amounts, stable identity, rate/currency blockers, retired items, bounded evidence and timed indexed-FK worker review)');
}finally{
  validationState?.close();opened?.close();assert.equal(path.dirname(root),os.tmpdir());fs.rmSync(root,{recursive:true,force:true});
}
})().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
