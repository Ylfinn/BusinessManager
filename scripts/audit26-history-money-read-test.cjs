'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict'),crypto=require('node:crypto'),Module=require('node:module');
const repo=path.resolve(process.env.BUSINESS_MANAGER_REPOSITORY||path.join(__dirname,'..'));
const native=process.argv.includes('--native'),unknownArg=process.argv.find(v=>v.startsWith('--unknown='));
if(native&&!process.versions.electron){const child=require('node:child_process').spawnSync(require(repo+'/vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:120000});process.exit(child.status??1);}
const reportRoot=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-history-money-evidence-'));
const report={native,overlay:process.env.COMMISSION_HISTORY_READ_OVERLAY||null,startedAt:new Date().toISOString(),checks:[]};
const tables=b=>Object.assign({},...Object.values(b.snapshot.modules).map(m=>m.tables));
const raw=row=>Object.fromEntries(['evidence_json','proposal_json','result_json','evidence_hash'].map(k=>[k,row[k]]));
const checksum=value=>require(repo+'/src/store/business-backup').checksum(value);
const sign=b=>{for(const m of Object.values(b.snapshot.modules))m.checksum=checksum(m.tables);const {checksum:old,...content}=b.snapshot;b.snapshot.checksum=checksum(content);};
const caught=error=>({code:error.code,message:error.message,stack:error.stack});
async function unknownCase(spec){
 assert(spec.root.startsWith(path.join(os.tmpdir(),'business-manager-money-v2-runtime-unknown-')));
 Object.assign(process.env,{BUSINESS_MANAGER_USER_DATA:spec.root,BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:native?'0':'1',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'1'});
 const old=Module._load;Module._load=function(name,...args){return name==='electron'?{app:{getPath:()=>spec.root}}:old.call(this,name,...args);};
 const SQL=await require(repo+'/vendor/sqljs/node_modules/sql.js')(),file=path.join(spec.root,'business-manager.sqlite');
 const initial=new SQL.Database(fs.readFileSync(file));try{initial.run('ALTER TABLE historical_repair DROP COLUMN source_amount_format_version');fs.writeFileSync(file,Buffer.from(initial.export()));}finally{initial.close();}
 const store=require(repo+'/src/store'),wire=require(repo+'/src/shared/money-wire');await store.loadState();
 const detail=await store.queryDatabaseDetail({module:'historicalRepairRecord',businessNo:spec.id,historyRepairAuthorized:true});
 assert.equal(detail.row.sourceAmountFormatVersion,0);assert.equal(detail.row.historicalMoneyStatus,'raw-only');assert.equal(detail.row.result,null);assert.equal(detail.row.proposal,null);assert.equal(detail.row.evidence.encoding,'preserved-json');assert.match(detail.row.historicalMoneyNotice,/没有|未知|原始/);
 assert.deepEqual(raw(detail.row),spec.original);const encoded=wire.envelope(detail,'NGN');assert.equal(encoded.row.result,null);assert.equal(encoded.row.result_json,spec.original.result_json);
 const before=tables(await store.queryBusinessBackupSnapshot());
 const repeat=await store.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{previewId:spec.id,evidenceHash:spec.original.evidence_hash,confirmAmounts:true,historyRepairAuthorized:true,actor:'audit-admin',actorId:1});
 assert.equal(repeat.alreadyApplied,true);assert.equal(repeat.historicalMoneyStatus,'raw-only');assert.equal(repeat.sourceAmountFormatVersion,0);assert.equal(repeat.before,undefined);assert.equal(repeat.originalResultJson,spec.original.result_json);
 const after=tables(await store.queryBusinessBackupSnapshot());assert.deepEqual(after.customer_commission_ledger,before.customer_commission_ledger);assert.deepEqual(raw(after.historical_repair.find(r=>r.id===spec.id)),spec.original);
 report.unknown={detail:encoded,repeat};report.checks.push('unmarked existing V2 record exposes original JSON and unknown units; no current-format guessing','unknown applied retry returns raw evidence without duplicate accounting');
}
(async()=>{
 if(unknownArg){await unknownCase(JSON.parse(fs.readFileSync(unknownArg.slice('--unknown='.length),'utf8')));return;}
 let appliedId,appliedHash,pendingId,pendingHash,order,source,candidate;
 const actor={actor:'audit-admin',actorId:1,historyRepairAuthorized:true};
 const f=await require(repo+'/scripts/fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native,completeOnboarding:true,beforeMigration:async s=>{
  const act=(name,payload)=>s.mutateActionInDatabase(name,{...payload,...actor});
  const draft=await s.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
  await s.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'History source format',type:'product_rate',currencyCode:'NGN',basis:'actual_payment',fulfillmentType:'monthly'});
  await s.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
  await act('desktop-sales-rep-save',{name:'HistoryFormatRep',baseSalary:0,commissionRate:0});await act('desktop-customer-save',{name:'HistoryFormatBuyer',salesRep:'HistoryFormatRep',returnBalance:0,commissionBalance:0});
  const category=await act('desktop-goods-category-save',{name:'HistoryFormatCategory'}),goods=await act('desktop-goods-save',{categoryId:category.id,name:'HistoryFormatGoods',size:'8',color:'NATURE',originalPrice:1000,stock:20,customerCommissionRate:0.1});
  order=(await s.mutateDesktopOrderCreateInDatabase({...actor,customer:'HistoryFormatBuyer',items:[{goodsId:goods.id,quantity:2}]})).order;
  await s.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:2000,collection:true});await act('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'HistoryFormatBuyer',items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity:1,unitPrice:1000,size:'8',color:'NATURE'}]});
  const preview=await s.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...actor,issueKey:'return-commission:'+order.id});assert(preview.canApply,preview.reason);
  appliedId=preview.previewId;appliedHash=preview.evidenceHash;
  await s.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...actor,previewId:appliedId,evidenceHash:appliedHash,confirmAmounts:true});
  const pending=await s.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...actor,issueKey:'return-commission:'+order.id});pendingId=pending.previewId;pendingHash=pending.evidenceHash;
  const captured=await s.captureMoneyMigrationSource();source=captured.backup;
  assert(tables(source).historical_repair.every(r=>r.source_amount_format_version===1),'new V1 previews must record trusted source format 1');
  const originalChecksum=checksum(source);candidate=await require(repo+'/src/store/money-candidate').prepareMoneyCandidate(source,{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:captured.sourceDatabaseBytes,sourceDatabaseHash:captured.sourceDatabaseHash});assert.equal(candidate.state,'candidate-review');assert.equal(checksum(source),originalChecksum);
  report.candidate=candidate;report.source=path.join(reportRoot,'source-v1.json');fs.writeFileSync(report.source,JSON.stringify(source,null,2));
 }});
 report.fixture=f.root;const s=f.store,wire=require(repo+'/src/shared/money-wire'),current=()=>s.queryBusinessBackupSnapshot();
 let currentBackup=await current(),history=tables(currentBackup).historical_repair;const original=tables(source).historical_repair.find(r=>r.id===appliedId);
 assert(history.every(r=>r.source_amount_format_version===1));assert.deepEqual(raw(history.find(r=>r.id===appliedId)),raw(original));
 const detail=await s.queryDatabaseDetail({module:'historicalRepairRecord',businessNo:appliedId,historyRepairAuthorized:true});
 const list=await s.queryDatabaseList({module:'historicalRepairHistory',historyRepairAuthorized:true,page:1,pageSize:20});
 assert.equal(detail.row.result.before.reversedAmount,10000);assert.equal(wire.envelope(detail,'USD').row.result.before.reversedAmount,'100.00');
 assert.equal(wire.envelope(list,'USD').rows.find(r=>r.id===appliedId).result.before.reversedAmount,'100.00');
 assert.deepEqual(raw(detail.row),raw(original));assert.equal(detail.row.evidence.json,original.evidence_json);
 report.knownLegacy={detail:wire.envelope(detail,'USD'),list:wire.envelope(list,'USD')};
 report.checks.push('full physical V1 candidate marks format 1 and preserves every original JSON/hash byte','known legacy detail/list show original NGN 100.00 even under USD company fallback');
 const beforeRetry=tables(await current());
 const retry=await s.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...actor,previewId:appliedId,evidenceHash:appliedHash,confirmAmounts:true});
 assert(retry.alreadyApplied);assert.equal(retry.before.reversedAmount,10000);assert.equal(wire.envelope(retry,'USD').before.reversedAmount,'100.00');
 assert.deepEqual(tables(await current()).customer_commission_ledger,beforeRetry.customer_commission_ledger);assert.deepEqual(raw(tables(await current()).historical_repair.find(r=>r.id===appliedId)),raw(original));
 report.checks.push('applied retry uses original format and does not duplicate money or alter evidence');
 await assert.rejects(()=>s.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...actor,previewId:pendingId,evidenceHash:pendingHash,confirmAmounts:true}),error=>error.code==='HISTORICAL_COMMISSION_REVIEW_REQUIRED');
 assert.deepEqual(tables(await current()).customer_commission_ledger,beforeRetry.customer_commission_ledger);assert.equal(tables(await current()).historical_repair.find(r=>r.id===pendingId).status,'preview');
 report.checks.push('old unsubmitted preview cannot cross the format/revision/evidence guards');
 const preview2=await s.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...actor,issueKey:'return-commission:'+order.id});
 await s.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...actor,previewId:preview2.previewId,evidenceHash:preview2.evidenceHash,confirmAmounts:true});
 const row2=tables(await current()).historical_repair.find(r=>r.id===preview2.previewId);assert.equal(row2.source_amount_format_version,2);
 const detail2=await s.queryDatabaseDetail({module:'historicalRepairRecord',businessNo:preview2.previewId,historyRepairAuthorized:true});assert.equal(detail2.row.result.before.reversedAmount,10000);assert.equal(wire.envelope(detail2,'NGN').row.result.before.reversedAmount,'100.00');
 report.checks.push('new V2 preview records source format 2; reading does not rescale minor units again');
 const backup=await current(),database=new f.SQL.Database(fs.readFileSync(f.file));
 try{
  const validate=value=>require(repo+'/src/store/business-backup').verifySnapshot(database,f.rows,require(repo+'/src/store/table-inventory.json'),value.snapshot);
  validate(backup);const missing=structuredClone(backup);for(const row of tables(missing).historical_repair)delete row.source_amount_format_version;sign(missing);validate(missing);
  const malformed=structuredClone(backup);tables(malformed).historical_repair[0].source_amount_format_version=3;sign(malformed);assert.throws(()=>validate(malformed),/来源金额格式/);
 }finally{database.close();}
 report.checks.push('backup 9 accepts pre-marker records as unknown and rejects unsupported source format 3');
 const physical=await s.createAutomaticDatabaseBackup('history-format-test',{force:true});const unknownRoot=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-v2-runtime-unknown-'));fs.copyFileSync(physical.path,path.join(unknownRoot,'business-manager.sqlite'));
 const specFile=path.join(reportRoot,'unknown-source.json');fs.writeFileSync(specFile,JSON.stringify({root:unknownRoot,id:appliedId,original:raw(original)}));
 const child=require('node:child_process').spawnSync(process.execPath,[__filename,'--unknown='+specFile,...(native?['--native']:[]),...(process.argv.includes('--overlay')?['--overlay']:[])],{env:{...process.env},windowsHide:true,encoding:'utf8',timeout:60000,maxBuffer:2000000});
 fs.writeFileSync(path.join(reportRoot,'unknown-child.log'),child.stdout+'\n'+child.stderr);assert.equal(child.status,0,child.stdout+'\n'+child.stderr);report.unknownChild=child.stdout;
 report.checks.push('existing unmarked V2 schema is adapted with unknown=0, never inferred from timestamps');
})().catch(error=>{report.error=caught(error);process.exitCode=1;}).finally(()=>{report.finishedAt=new Date().toISOString();report.passed=!report.error;const file=path.join(reportRoot,'result.json');fs.writeFileSync(file,JSON.stringify(report,null,2));console.log(JSON.stringify({passed:report.passed,native,checks:report.checks,error:report.error,result:file}));});
