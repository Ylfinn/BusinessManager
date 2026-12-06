'use strict';
// Scoped independent probe. No production paths or installation are used.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const repo=path.resolve(__dirname,'..');
const value=(key,fallback)=>process.argv.find(v=>v.startsWith(key+'='))?.slice(key.length+1)||fallback;
const mode=value('--case','monthly'),native=process.argv.includes('--native'),quantity=Number(value('--followup-quantity','2'));
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require(repo+'/vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:120000});process.exit(r.status??1);}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-commission-fields-'+mode+'-'));
const sources=['src/shared/money-fields.json','src/shared/money-wire.js','src/store/money-migration.js','src/store/money-v2-integrity.js','src/store.js','src/store/history-repair.js','src/store/monthly-return.js'];
const hashes=()=>Object.fromEntries(sources.map(p=>[p,crypto.createHash('sha256').update(fs.readFileSync(path.join(repo,p))).digest('hex')]));
const result={case:mode,native,quantity,root,overlay:process.env.COMMISSION_FIELD_REVIEW_OVERLAY||null,startedAt:new Date().toISOString(),sourceHashesBefore:hashes(),findings:[]};
const selected=['return_order','return_order_item','customer_commission_ledger','commission_return_state','customer_commission_adjustment','historical_repair','customer_return_account'];
const tablesOf=b=>Object.assign({},...Object.values(b.snapshot.modules).map(m=>m.tables));
const take=t=>Object.fromEntries(selected.map(name=>[name,structuredClone(t[name]||[])]));
const same=(name,actual,expected)=>{if(JSON.stringify(actual)!==JSON.stringify(expected))result.findings.push({name,actual,expected});};
function compareJsonAmounts(before,after,pathName,currency){
 const monetary=new Set(['amountDelta','baseDelta','instantDelta','walletDelta','deferredDelta','earnedDelta','walletLedgerDelta','returnCreditAdjustment','commissionBenefitRetained','commissionInstantDeductionReversal','commissionWalletCreditReversal','commissionDeferredReversal','commissionWalletBalanceDebit','recoveryApplied','reversedAmount','earned','eligibleBase','componentEarned','deferredRecovery','instantDeduction','walletCredit','deferred','quantity','sourceQuantity','returnedQuantity','algorithmVersion']);
 if(!before||typeof before!=='object')return;
 for(const [k,v]of Object.entries(before)){
  if(typeof v==='number'&&monetary.has(k)){
   const nonMoney=['quantity','sourceQuantity','returnedQuantity','algorithmVersion'].includes(k);
   assert(Number.isSafeInteger(v),'This fixture uses whole-unit posted legacy amounts');
   const factor={NGN:100n,USD:100n,XOF:1n}[currency];assert(factor);
   const expected=nonMoney?v:Number(BigInt(v)*factor);
   same(pathName+'.'+k,after?.[k],expected);
  }else if(v&&typeof v==='object')compareJsonAmounts(v,after?.[k],pathName+'.'+k,currency);
 }
}
(async()=>{
 let order,goods,customerId,firstReturn,source;
 const fixture=await require(repo+'/scripts/fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native,completeOnboarding:true,beforeMigration:async s=>{
  const act=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'audit-admin',actorId:1});
  const draft=await s.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',{actor:'audit-admin'});
  const rule={versionId:draft.versionId,name:'Independent migrated return '+mode,currencyCode:'NGN',type:mode==='monthly'?'monthly_tier':'product_rate',basis:'actual_payment',fulfillmentType:mode==='wallet'?'wallet':['instant','reconciliation'].includes(mode)?'instant_deduction':'monthly',tierAlgorithm:'volume',tiers:mode==='monthly'?[{minAmount:0,maxAmount:null,ratePercent:10}]:[],actor:'audit-admin'};
  await s.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',rule);
  await s.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'audit-admin'});
  await act('desktop-sales-rep-save',{name:'FieldAuditRep',baseSalary:0,commissionRate:0});
  customerId=(await act('desktop-customer-save',{name:'FieldAuditBuyer',salesRep:'FieldAuditRep',returnBalance:0,commissionBalance:0})).id;
  const category=await act('desktop-goods-category-save',{name:'FieldAuditCategory'});
  goods=await act('desktop-goods-save',{categoryId:category.id,name:'FieldAuditGoods',size:'8',color:'NATURE',originalPrice:1000,stock:20,customerCommissionRate:0.1});
  order=(await s.mutateDesktopOrderCreateInDatabase({customer:'FieldAuditBuyer',items:[{goodsId:goods.id,quantity:3}],actor:'audit-admin'})).order;
  await s.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:mode==='reconciliation'?1000:mode==='instant'?2700:3000,collection:true,actor:'audit-admin',actorId:1});
  firstReturn=await act('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'FieldAuditBuyer',items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity:1,unitPrice:1000,size:'8',color:'NATURE'}]});
  if(mode==='reconciliation'){
   assert.equal(firstReturn.row.receivableReduction,1000);assert.equal(firstReturn.row.deductionAmount,0);
   const beforePayment=(await s.queryDatabaseDetail({module:'orders',businessNo:order.orderNo})).row;
   assert.equal(beforePayment.paidAmount,1100);assert.equal(beforePayment.arrearsAmount,900);
   const collected=await s.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:800,collection:true,actor:'audit-admin',actorId:1});
   assert.equal(collected.paymentRecord.cashAmount,800);assert.equal(collected.paymentRecord.commissionDeduction,100);
  }
  if(mode==='history'){
   // Simulate an earlier writer's allocation-version tag; keep every amount,
   // source line, quantity and rate unchanged, then use the real repair action.
   const old=await s.queryBusinessBackupSnapshot(),checksum=require(repo+'/src/store/business-backup').checksum;
   const downgrade=v=>{if(!v||typeof v!=='object')return;for(const[k,x]of Object.entries(v)){if(k==='allocationVersion')v[k]=1;else if(typeof x==='string'&&/_json$/.test(k)){try{const p=JSON.parse(x);downgrade(p);v[k]=JSON.stringify(p);}catch{}}else if(x&&typeof x==='object')downgrade(x);}};
   downgrade(old.snapshot);
   for(const m of Object.values(old.snapshot.modules))m.checksum=checksum(m.tables);const {checksum:ignored,...content}=old.snapshot;old.snapshot.checksum=checksum(content);
   await s.importStateAndAiSnapshot(old.snapshot.data,old.snapshot.ai,null,old.snapshot);
   const authorized={actor:'audit-admin',actorId:1,historyRepairAuthorized:true};
   result.historyPreview=await s.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...authorized,issueKey:'return-commission:'+order.id});
   assert(result.historyPreview.canApply,result.historyPreview.reason);
   result.historyConfirm=await s.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...authorized,previewId:result.historyPreview.previewId,evidenceHash:result.historyPreview.evidenceHash,confirmAmounts:true});
  }
  if(value('--switch-company','')){
   const state=await s.loadState(),config=state.configs.find(c=>c.code==='currency_code');
   try { await act('desktop-system-record-save',{entity:'configs',...config,value:value('--switch-company','')}); }
   catch (error) {
    if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(s.getSqliteStorePath(),value('--switch-company',''));
   }
  }
  const capture=await s.captureMoneyMigrationSource();source=capture.backup;
  result.sourceSchemaVersion=source.schemaVersion;result.sourceAmountFormat=source.snapshot.amountFormatVersion;assert.equal(result.sourceAmountFormat,1);
  result.sourcePath=path.join(root,'ordinary-v1-backup.json');fs.writeFileSync(result.sourcePath,JSON.stringify(source,null,2));
  result.before=take(tablesOf(source));
  const fingerprint=require(repo+'/src/store/business-backup').checksum(source);
  try{result.fullCandidate=await require(repo+'/src/store/money-candidate').prepareMoneyCandidate(source,{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:capture.sourceDatabaseBytes,sourceDatabaseHash:capture.sourceDatabaseHash});}
  catch(error){result.candidateError={code:error.code,message:error.message,stack:error.stack};}
  result.sourceUnchanged=require(repo+'/src/store/business-backup').checksum(source)===fingerprint;
  assert(result.sourceUnchanged);
  assert.equal(result.fullCandidate?.canConvert,true,JSON.stringify(result.fullCandidate?.issues || result.candidateError));
  assert.equal(result.fullCandidate.state,'candidate-review');assert(result.fullCandidate.candidatePath);
  if(result.fullCandidate?.candidatePath){
   const SQL=await require(repo+'/vendor/sqljs/node_modules/sql.js')(),db=new SQL.Database(fs.readFileSync(result.fullCandidate.candidatePath));
   const rows=(q)=>{const st=db.prepare(q);try{const rows=[];while(st.step())rows.push(st.getAsObject());return rows;}finally{st.free();}};
   try{result.candidateTables=Object.fromEntries(selected.map(t=>[t,rows('SELECT * FROM '+t)]));result.candidateQuick=rows('PRAGMA quick_check');result.candidateForeignKeys=rows('PRAGMA foreign_key_check');}
   finally{db.close();}
  }
  return {};
 }});
 result.fixtureRoot=fixture.root;result.activeAmountFormat=(await fixture.store.queryDatabaseBootstrap()).settings.amountFormatVersion;
 const migratedTables=tablesOf(await fixture.store.queryBusinessBackupSnapshot());
 result.after=take(migratedTables);
 require(repo+'/src/store/money-v2-integrity').validateV2FundsTables(migratedTables);
 if(mode==='history')same('historical repair original evidence and result remain byte-identical',result.after.historical_repair,result.before.historical_repair);
 result.integrityChecks=[];
 const mustReject=(name,mutate)=>{
  const changed=structuredClone(migratedTables);mutate(changed);
  try{require(repo+'/src/store/money-v2-integrity').validateV2FundsTables(changed);result.integrityChecks.push({name,rejected:false});result.findings.push({name:'integrity: '+name,expected:'reject',actual:'accepted'});}
  catch(error){assert.equal(error.code,'BACKUP_INTEGRITY_INVALID',name+' must fail on the intended integrity contract');result.integrityChecks.push({name,rejected:true,error:{code:error.code,message:error.message}});}
 };
 if(mode==='monthly'){
  for(const [field,label]of [['earned','earned'],['eligibleBase','basis'],['componentEarned','component'],['deferredRecovery','recovery']])mustReject('period '+label+' differs from SQL',t=>{
   const row=t.commission_return_state[0],p=JSON.parse(row.period_targets_json),key=Object.keys(p)[0];p[key][field]=(p[key][field]||0)+1;if(field==='earned')p[key].deferred+=1;row.period_targets_json=JSON.stringify(p);
  });
  mustReject('unconverted original period JSON',t=>{t.commission_return_state[0].period_targets_json=result.before.commission_return_state[0].period_targets_json;});
  mustReject('nonexistent source month',t=>{const row=t.commission_return_state[0],p=JSON.parse(row.period_targets_json);row.period_targets_json=JSON.stringify({'2026-13':Object.values(p)[0]});});
  mustReject('cumulative state conflicts with original order currency',t=>{t.commission_return_state[0].money_currency_code='USD';});
 }
 if(mode==='history')mustReject('allocation correction conflicts with original order currency',t=>{assert(t.commission_allocation_correction?.length);t.commission_allocation_correction[0].money_currency_code='USD';});
 const wire=require(repo+'/src/shared/money-wire');
 for(const field of ['amountDelta','baseDelta','instantDelta','walletDelta','deferredDelta','earnedDelta','walletLedgerDelta','returnCreditAdjustment','recoveryApplied','reversedAmount']){
  same('wire positive '+field,wire.envelope({currencyCode:'NGN',[field]:10000},'NGN')[field],'100.00');
  same('wire negative '+field,wire.envelope({currencyCode:'NGN',[field]:-10000},'NGN')[field],'-100.00');
 }
 const counters={currencyCode:'NGN',quantity:3,sourceQuantity:3,returnedQuantity:1,algorithmVersion:2,rateScale:10000000};
 const encoded=wire.envelope(counters,'NGN');for(const key of Object.keys(counters))same('wire non-money '+key,encoded[key],counters[key]);
 for(const [representation,converted] of [['physical-candidate',result.candidateTables],['runtime',result.after]]) for(const table of selected){
  for(const previous of result.before[table]){
   const next=converted[table].find(row=>['id','order_id','order_line_id','customer_id','currency_code'].every(key=>previous[key]===undefined || row[key]===previous[key]));assert(next,representation+' missing '+table+' original record');
   for(const column of ['payload_json','period_targets_json','payment_targets_json','commission_snapshot_json']){
    if(!previous[column])continue;let p,n;try{p=JSON.parse(previous[column]);n=JSON.parse(next[column]);}catch{continue;}
    compareJsonAmounts(p,n,representation+'.'+table+':'+(previous.id||previous.order_line_id)+'.'+column,'NGN');
   }
  }
 }
 result.queryLedger=await fixture.store.queryDatabaseList({module:'returnAccountLedger',filters:{customerId,exactCustomer:'FieldAuditBuyer',currencyCode:'NGN'},page:1,pageSize:50});
 if(mode==='reconciliation') {
  const account=migratedTables.customer_return_account.find(row=>row.customer_id===customerId && row.currency_code==='NGN');
  const savedOrder=migratedTables.sales_order.find(row=>row.id===order.id);
  assert.equal(savedOrder.customer_id,customerId);assert.equal(savedOrder.return_receivable_reduction,100000);assert.equal(savedOrder.arrears_amount,0);
  assert.equal(savedOrder.paid_amount,200000);assert.equal(account?.available_balance ?? 0,0);
  assert.equal(result.queryLedger.rows.length,0,'A return fully absorbed by unpaid principal is not a return-wallet movement.');
 } else assert(result.queryLedger.rows.length>0,'The ledger query must identify the intended fixture customer, not an empty result.');
 same('return ledger must not invent an opening adjustment',result.queryLedger.rows.filter(row=>row.type==='历史期初退货余额'),[]);
 const oldReturnAdjustments=result.before.customer_commission_ledger.reduce((sum,row)=>sum+(JSON.parse(row.payload_json||'{}').returnCreditAdjustment||0),0);
 same('queried cumulative return-credit adjustment',result.queryLedger.rows.filter(row=>row.type==='退货佣金累计调整').reduce((sum,row)=>sum+row.balanceDelta,0),oldReturnAdjustments*100);
 const beforeNext=take(tablesOf(await fixture.store.queryBusinessBackupSnapshot()));
 try{
  result.secondReturn=await fixture.store.mutateActionInDatabase('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'FieldAuditBuyer',items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity,unitPrice:'1000',size:'8',color:'NATURE'}],actor:'audit-admin',actorId:1});
 }catch(error){result.followupError={code:error.code,message:error.message,stack:error.stack};result.findings.push({name:'ordinary V2 continuation of original partially returned order',expected:'success with unchanged original rule',actual:result.followupError});}
 result.final=take(tablesOf(await fixture.store.queryBusinessBackupSnapshot()));
 if(result.followupError)result.rejectedWithoutPartialWrite=JSON.stringify(beforeNext)===JSON.stringify(result.final);
 else{
  const earned=result.final.customer_commission_ledger.filter(r=>r.order_id===order.id).reduce((sum,r)=>sum+r.earned_amount,0);
  same('final earned commission after cumulative return',earned,(2-quantity)*10000);
 }
 result.successfulInvariantChecks=result.findings.length===0&&!result.candidateError;
 if(!result.successfulInvariantChecks)process.exitCode=1;
})().catch(error=>{result.harnessError={code:error.code,message:error.message,stack:error.stack};process.exitCode=1;}).finally(()=>{
 result.sourceHashesAfter=hashes();result.sourceStable=JSON.stringify(result.sourceHashesBefore)===JSON.stringify(result.sourceHashesAfter);
 if(!result.sourceStable)process.exitCode=1;
 result.finishedAt=new Date().toISOString();const output=path.join(root,'result.json');fs.writeFileSync(output,JSON.stringify(result,null,2));
 console.log(JSON.stringify({mode,native,sourceStable:result.sourceStable,fullCandidate:result.fullCandidate?.state,candidateError:result.candidateError,findings:result.findings,followupError:result.followupError,harnessError:result.harnessError,result:output}));
});
