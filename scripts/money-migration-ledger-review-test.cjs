'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
if(process.argv.includes('--native') && !process.versions.electron) {
  const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0'},windowsHide:true,stdio:'inherit'});
  process.exit(result.status ?? 1);
}
const {reviewLegacyPaymentLedgers}=require('../src/store/money-migration-ledger-review');
const validation=require('../src/store/backup-validation-store'),native=require('../src/store/backup-native');
const {decimalToMinor,addMinorAmounts}=require('../src/shared/money');
const migration=require('../src/store/money-migration'),{checksum}=require('../src/store/business-backup');
const prefix='MONEY_PAYMENT_LEDGER_',codes={reference:prefix+'REFERENCE_REVIEW_REQUIRED',amount:prefix+'AMOUNT_REVIEW_REQUIRED',missing:prefix+'MISSING_REVIEW_REQUIRED'};
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-ledger-review-test-'));
const paymentMoney=['commission_earned','commission_auto_deduction','commission_wallet_credit','commission_deferred','commission_recovery_applied','commission_balance_deduction'];
const ledgerMoney=['earned_amount','deduction_amount','wallet_amount','deferred_amount','recovery_delta','balance_delta'];
const validatorSource=fs.readFileSync(path.resolve(__dirname,'../src/store/money-v2-integrity.js'),'utf8');
const validate=new Function('validation','addMinorAmounts','invalid',validatorSource.slice(validatorSource.indexOf('function validateV2PaymentLedgers('),validatorSource.indexOf('function validateV2DocumentCurrencies('))+'\nreturn validateV2PaymentLedgers;')
  (validation,addMinorAmounts,message=>{throw new Error(message);});
let checks=0,ordinal=0;
function fixture() {
  return {order_payment:[{id:41,order_id:8,order_no:'TEST-ORDER',commission_event_key:'legacy:payment:41',deleted_at:null,
    commission_earned:12,commission_auto_deduction:0,commission_wallet_credit:0,commission_deferred:12,
    commission_recovery_applied:0,commission_balance_deduction:0,payload_json:'{}'}],
  customer_commission_ledger:[{id:51,payment_id:41,order_id:8,order_no:'TEST-ORDER',event_key:'legacy:payment:41',
    source_type:'order_payment',source_id:'opaque-import-source',event_type:'legacy_payment_earned',status:'posted',currency_code:'NGN',
    earned_amount:12,deduction_amount:0,wallet_amount:0,deferred_amount:12,recovery_delta:0,balance_delta:0,payload_json:'{}'}]};
}
function currentFixture() {
  const tables=fixture(),payment=tables.order_payment[0],ledger=tables.customer_commission_ledger[0];
  payment.commission_event_key=ledger.event_key='customer-commission:payment:41';ledger.event_type='earn';return tables;
}
function outcome(tables,currencyFor,assertCurrent) {
  const issues=[],summary=reviewLegacyPaymentLedgers(tables,{currencyFor,issues,assertCurrent});return {issues,summary};
}
function diskOutcome(tables,currencyFor,indexed,idType,assertCurrent) {
  const file=path.join(root,'source-'+(++ordinal)+'.sqlite'),db=native.openNativeDatabase(file);
  const prototype=fixture();
  try {
    for(const [table,rows] of Object.entries(tables)) {
      const columns=[...new Set([...Object.keys(prototype[table][0]),...rows.flatMap(row=>Object.keys(row))])];
      const identity=new Set(['id','order_id','payment_id']),numeric=new Set(table==='order_payment'?paymentMoney:ledgerMoney);
      db.run('CREATE TABLE '+native.quoted(table)+'('+columns.map(column=>native.quoted(column)+' '+(identity.has(column)?idType:numeric.has(column)?'NUMERIC':'TEXT')+(column==='id'?' PRIMARY KEY':'')).join(',')+')');
      const insert=db.native.prepare('INSERT INTO '+native.quoted(table)+' VALUES('+columns.map(()=>'?').join(',')+')');
      for(const row of rows)insert.run(...columns.map(column=>row[column] ?? null));
      if(indexed)db.run('CREATE INDEX '+native.quoted('event_'+table)+' ON '+native.quoted(table)+'('+native.quoted(table==='order_payment'?'commission_event_key':'event_key')+')');
    }
  } finally {db.close();}
  const digest=()=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),before=digest();
  const source=native.openNativeDatabase(file,{readonly:true});let state;
  try {
    state=validation.createValidationTables(source,{tableNames:Object.keys(tables),workDirectory:root});
    for(const rows of Object.values(state.tables))for(const method of ['map','filter','reduce'])
      Object.defineProperty(rows,method,{value(){throw new Error('Disk preflight must not materialize business arrays.');}});
    return outcome(state.tables,currencyFor,assertCurrent);
  } finally {
    state?.close();source.close();assert.equal(digest(),before,'Disk preflight must preserve sealed source bytes.');
    assert(!fs.existsSync(file+'-wal') || !fs.statSync(file+'-wal').size,'Read-only preflight must not create a source WAL.');
  }
}
function check(tables,{currencyFor=()=> 'NGN',valid=null}={}) {
  const before=JSON.stringify(tables),result=outcome(tables,currencyFor);
  assert.equal(JSON.stringify(tables),before,'Preflight must never relink or modify saved monetary facts.');
  for(const idType of ['INTEGER','NUMERIC'])for(const indexed of [false,true])
    assert.deepEqual(diskOutcome(tables,currencyFor,indexed,idType),result,'Array, scratch-group and indexed disk preflight must agree for '+idType+' IDs.');
  for(const issue of result.issues) {
    assert.equal(issue.table,'order_payment');
    for(const field of ['id','orderNo','field','expectedValue','actualValue','message'])assert(Object.hasOwn(issue,field),field);
    assert.match(issue.message,/请/);assert(Object.values(codes).includes(issue.code));
  }
  if(valid!==null) {
    const candidate=structuredClone(tables);
    for(const payment of candidate.order_payment) {
      const currency=currencyFor('order_payment',payment);
      for(const field of paymentMoney)payment[field]=decimalToMinor(String(payment[field]),currency,{posting:false});
      payment.money_currency_code=currency;
    }
    for(const ledger of candidate.customer_commission_ledger)for(const field of ledgerMoney)
      ledger[field]=decimalToMinor(String(ledger[field]),ledger.currency_code,{posting:false});
    if(valid)assert.doesNotThrow(()=>validate(candidate));else assert.throws(()=>validate(candidate));
    assert.equal(result.issues.length===0,valid,'Preflight must match strict candidate payment-ledger acceptance.');
  }
  checks++;return result;
}
const only=(result,kind,count=1)=>{assert.equal(result.issues.length,count,JSON.stringify(result));assert(result.issues.every(issue=>issue.code===codes[kind]));};
function legacyBackup() {
  const tables=fixture(),payment=tables.order_payment[0];
  const record={id:payment.id,orderId:payment.order_id,orderNo:payment.order_no,commissionEventKey:payment.commission_event_key,currencyCode:'NGN'};
  for(const field of paymentMoney)record[field.replace(/_([a-z])/g,(_,letter)=>letter.toUpperCase())]=payment[field];
  payment.payload_json=JSON.stringify(record);
  const order={id:8,orderNo:'TEST-ORDER',currencyCode:'NGN',items:[],paymentRecords:[record]};
  tables.sales_order=[{id:8,order_no:'TEST-ORDER',commission_currency_code:'NGN',payload_json:JSON.stringify(order)}];
  const snapshot={version:1,amountFormatVersion:1,data:{orders:[structuredClone(order)],configs:[{code:'currency_code',value:'NGN'}]},
    modules:{business:{tables,counts:Object.fromEntries(Object.entries(tables).map(([name,rows])=>[name,rows.length])),checksum:checksum(tables)}}};
  snapshot.checksum=checksum(snapshot);return {schemaVersion:7,snapshot};
}
function reseal(backup) {
  const snapshot=backup.snapshot;for(const module of Object.values(snapshot.modules))module.checksum=checksum(module.tables);
  const {checksum:_old,...content}=snapshot;snapshot.checksum=checksum(content);return backup;
}
try {
  only(check(fixture(),{valid:true}),'reference',0);
  let tables=fixture();tables.customer_commission_ledger[0].payment_id=31;
  let result=check(tables,{valid:false});only(result,'reference');
  assert.deepEqual([result.issues[0].id,result.issues[0].field,result.issues[0].expectedValue,result.issues[0].actualValue],['41','id',31,41]);
  tables=fixture();Object.assign(tables.customer_commission_ledger[0],{payment_id:31,earned_amount:15,deferred_amount:15});
  result=check(tables,{valid:false});assert.equal(result.summary.referenceCount,1);assert.equal(result.summary.amountCount,2);
  assert.deepEqual(result.issues.filter(issue=>issue.code===codes.amount).map(issue=>issue.field),['commission_earned','commission_deferred']);
  tables=fixture();tables.customer_commission_ledger=[];only(check(tables,{valid:false}),'missing');
  tables=fixture();tables.customer_commission_ledger.push({...tables.customer_commission_ledger[0],id:52});only(check(tables),'reference');
  for(const [field,value] of [['source_type','return_order'],['event_type','legacy_return_reversal'],['status','cancelled']]) {
    tables=fixture();tables.customer_commission_ledger[0][field]=value;only(check(tables,{valid:false}),'reference');
  }
  tables=fixture();tables.customer_commission_ledger[0].order_id=9;only(check(tables,{valid:false}),'reference');
  tables=fixture();tables.customer_commission_ledger[0].currency_code='USD';only(check(tables,{valid:false}),'reference');
  tables=fixture();tables.customer_commission_ledger[0].event_key='different-event';
  result=check(tables,{valid:false});assert.equal(result.summary.missingCount,1);assert.equal(result.summary.referenceCount,1);
  tables=fixture();tables.order_payment=[];result=check(tables,{valid:false});only(result,'missing');assert.equal(result.issues[0].id,'41');
  for(const lifecycle of ['reversal','restoration']) {
    tables=fixture();tables.order_payment[0].payload_json=JSON.stringify({[lifecycle]:true});tables.customer_commission_ledger=[];
    result=check(tables,{valid:true});assert.equal(result.summary.checkedPaymentCount,0);
    tables.customer_commission_ledger=fixture().customer_commission_ledger;tables.customer_commission_ledger[0].payment_id=31;
    only(check(tables,{valid:false}),'reference');
    tables.customer_commission_ledger[0].payment_id=41;only(check(tables,{valid:true}),'reference',0);
    tables.customer_commission_ledger[0].earned_amount=13;only(check(tables,{valid:false}),'amount');
  }
  for(const legacyCase of ['zero','deleted']) {
    tables=fixture();if(legacyCase==='zero')for(const field of paymentMoney)tables.order_payment[0][field]=0;
    else tables.order_payment[0].deleted_at='2020-01-01';
    tables.customer_commission_ledger=[];assert.equal(check(tables,{valid:true}).summary.checkedPaymentCount,0);
    tables.customer_commission_ledger=fixture().customer_commission_ledger;tables.customer_commission_ledger[0].payment_id=31;
    assert(check(tables,{valid:false}).issues.some(issue=>issue.code===codes.reference));
  }
  tables=currentFixture();for(const field of paymentMoney)tables.order_payment[0][field]=0;
  for(const field of ledgerMoney)tables.customer_commission_ledger[0][field]=0;
  only(check(tables,{valid:true}),'reference',0);tables.customer_commission_ledger=[];only(check(tables,{valid:false}),'missing');
  tables=currentFixture();tables.order_payment[0].deleted_at='2020-01-01';
  for(const field of paymentMoney)tables.order_payment[0][field]=0;for(const field of ledgerMoney)tables.customer_commission_ledger[0][field]=0;
  only(check(tables,{valid:true}),'reference',0);tables.customer_commission_ledger=[];only(check(tables,{valid:false}),'missing');
  for(const event of ['earn','monthly_delta','balance_payment']) {
    tables=currentFixture();Object.assign(tables.order_payment[0],{commission_earned:15,commission_auto_deduction:2,
      commission_wallet_credit:4,commission_deferred:6,commission_recovery_applied:3,commission_balance_deduction:1});
    Object.assign(tables.customer_commission_ledger[0],{event_type:event,status:'settled',earned_amount:15,deduction_amount:2,
      wallet_amount:4,deferred_amount:6,recovery_delta:-3,balance_delta:3});only(check(tables,{valid:true}),'amount',0);
  }
  for(const currency of ['NGN','USD','XOF']) {
    tables=fixture();tables.customer_commission_ledger[0].currency_code=currency;
    const value=currency==='XOF'?12:12.34;tables.order_payment[0].commission_earned=tables.order_payment[0].commission_deferred=value;
    tables.customer_commission_ledger[0].earned_amount=tables.customer_commission_ledger[0].deferred_amount=value;
    only(check(tables,{currencyFor:()=>currency,valid:true}),'amount',0);
  }
  tables=fixture();tables.customer_commission_ledger[0].earned_amount=99;
  only(check(tables,{currencyFor:()=>''}),'amount',0);only(check(tables,{currencyFor:()=> 'UNSUPPORTED'}),'amount',0);
  tables=fixture();tables.customer_commission_ledger[0].currency_code='';
  only(check(tables,{currencyFor:table=>table==='order_payment'?'NGN':''}),'amount',0);
  tables.customer_commission_ledger[0].earned_amount=99;
  result=check(tables);assert(result.issues.some(issue=>issue.code===codes.amount && issue.field==='commission_earned'),
    'A confirmed ledger currency must reveal saved amount conflicts even if its currency column was absent.');
  for(const field of ['commission_auto_deduction','commission_wallet_credit','commission_recovery_applied','commission_balance_deduction']) {
    tables=currentFixture();tables.order_payment[0][field]=1;result=check(tables,{valid:false});
    assert(result.issues.some(issue=>issue.code===codes.amount && issue.field===field),field);
  }
  tables=currentFixture();tables.customer_commission_ledger[0].earned_amount=13;result=check(tables,{valid:false});
  const conservation=result.issues.find(issue=>issue.field==='ledger.earned_amount');assert(conservation);
  assert.deepEqual([conservation.expectedValue,conservation.actualValue],['12.00',13]);
  tables=fixture();tables.customer_commission_ledger[0].deduction_amount=999;
  only(check(tables,{valid:true}),'amount',0);
  tables=currentFixture();Object.assign(tables.order_payment[0],{commission_earned:0,commission_deferred:0,commission_wallet_credit:90071992547409.9});
  Object.assign(tables.customer_commission_ledger[0],{earned_amount:0,deferred_amount:90071992547409.9,wallet_amount:90071992547409.9,balance_delta:90071992547409.9});
  result=check(tables,{valid:false});assert(result.issues.some(issue=>issue.field==='ledger.earned_amount' && issue.expectedValue==='180143985094819.80'));
  tables=fixture();delete tables.order_payment;only(check(tables),'missing',0);
  tables=fixture();delete tables.customer_commission_ledger;only(check(tables),'missing',0);
  only(check({}),'missing',0);
  tables=fixture();tables.order_payment.push({...tables.order_payment[0],id:42});tables.customer_commission_ledger[0].payment_id=31;
  result=check(tables,{valid:false});assert.equal(result.summary.missingCount,1,'An ambiguous same-event payment cannot substitute for a missing original.');
  assert.equal(tables.customer_commission_ledger[0].payment_id,31);assert.equal(tables.customer_commission_ledger[0].source_id,'opaque-import-source');
  const cancelled=Object.assign(new Error('review cancelled'),{code:'TEST_REVIEW_CANCELLED'});
  for(const indexed of [false,true]) {
    let calls=0;assert.throws(()=>diskOutcome(fixture(),()=> 'NGN',indexed,'NUMERIC',()=>{if(++calls===2)throw cancelled;}),error=>error===cancelled);
  }
  assert.throws(()=>outcome(fixture(),()=> 'NGN',()=>{throw cancelled;}),error=>error===cancelled);
  let finishCalls=0;assert.throws(()=>outcome({order_payment:[],customer_commission_ledger:[]},()=> 'NGN',()=>{if(++finishCalls===2)throw cancelled;}),error=>error===cancelled);
  tables=fixture();tables.customer_commission_ledger[0].earned_amount=99;
  const guardedIssues=[];let revoked=false;
  assert.throws(()=>reviewLegacyPaymentLedgers(tables,{currencyFor(){revoked=true;return 'NGN';},issues:guardedIssues,
    assertCurrent(){if(revoked)throw cancelled;}}),error=>error===cancelled);
  assert.equal(guardedIssues.length,0,'An issue must not be emitted after review authority is lost.');
  let engineChecks=0;
  for(const rebuildCompatibilitySnapshots of [false,true]) {
    const options={rebuildCompatibilitySnapshots},backup=legacyBackup(),before=JSON.stringify(backup);
    const plan=migration.planMoneyMigration(backup,options);assert.equal(plan.canConvert,true,JSON.stringify(plan.issues));
    assert(plan.proposedBackup);assert.equal(JSON.stringify(backup),before);validate(plan.proposedBackup.snapshot.modules.business.tables);
    const broken=structuredClone(backup),ledger=broken.snapshot.modules.business.tables.customer_commission_ledger[0];
    Object.assign(ledger,{payment_id:31,earned_amount:15,deferred_amount:15});reseal(broken);
    const brokenBefore=JSON.stringify(broken),blocked=migration.planMoneyMigration(broken,options);
    assert.equal(blocked.canConvert,false);assert.equal(blocked.proposedBackup,null);
    assert.equal(blocked.issues.filter(issue=>issue.code===codes.reference).length,1);
    assert.deepEqual(blocked.issues.filter(issue=>issue.code===codes.amount).map(issue=>issue.field),['commission_earned','commission_deferred']);
    assert.equal(JSON.stringify(broken),brokenBefore,'Actual migration planning must preserve the sealed original source.');
    const noCurrency=structuredClone(broken);noCurrency.snapshot.modules.business.tables.customer_commission_ledger[0].currency_code='';reseal(noCurrency);
    const unresolved=migration.planMoneyMigration(noCurrency,options);
    assert.equal(unresolved.canConvert,false);assert(unresolved.issues.some(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED'));
    assert.equal(unresolved.issues.filter(issue=>issue.code===codes.amount).length,0,'Unknown currency must not produce guessed nominal amount conflicts.');
    const resolved=migration.planMoneyMigration(noCurrency,{...options,currencyResolutions:{'customer_commission_ledger:51':'NGN'}});
    assert.equal(resolved.canConvert,false);assert.equal(resolved.proposedBackup,null);
    assert.deepEqual(resolved.issues.filter(issue=>issue.code===codes.amount).map(issue=>issue.field),['commission_earned','commission_deferred'],
      'Actual engine currency confirmation must reveal rather than hide original ledger amount conflicts.');
    const issues=[],context=migration.createMoneyMigrationContext(broken.snapshot,broken.snapshot.modules.business.tables,options,{issues});
    context.finalizeReview();const finalized=JSON.stringify(issues);context.finalizeReview();assert.equal(JSON.stringify(issues),finalized,'Finalizing twice must not append duplicate ledger issues.');
    const interruptedIssues=[];let finalizing=false,failReview=true,finalizeGuardCalls=0;
    const interrupted=migration.createMoneyMigrationContext(backup.snapshot,backup.snapshot.modules.business.tables,options,{
      issues:interruptedIssues,
      onProgress({phase}){if(phase==='checking-money-payment-ledgers')finalizing=true;},
      assertCurrent(){if(finalizing && failReview && ++finalizeGuardCalls===2)throw cancelled;}
    });
    assert.throws(()=>interrupted.finalizeReview(),error=>error===cancelled,'Cancellation during final preflight must reject the review.');
    const interruptedBefore=JSON.stringify(interruptedIssues),callsAtFailure=finalizeGuardCalls;
    failReview=false;finalizing=false;
    assert.throws(()=>interrupted.finalizeReview(),error=>error===cancelled,
      'A failed context must retain the same failure after authority is restored instead of returning as finalized.');
    assert.equal(finalizeGuardCalls,callsAtFailure,'A failed review context must not silently retry final preflight.');
    assert.equal(JSON.stringify(interruptedIssues),interruptedBefore);
    assert.equal(JSON.stringify(backup),before,'Interrupted finalization must preserve the original sealed source.');
    engineChecks++;
  }
  console.log(JSON.stringify({ok:true,checks,engineChecks,idTypes:['INTEGER','NUMERIC'],diskModes:['scratch-groups','indexed-groups'],driver:require('../src/store/sqlite-driver').nativeDriverStatus().driver}));
} finally {fs.rmSync(root,{recursive:true,force:true});}
