'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),cp=require('node:child_process');
const fixture=require('./store-source-fixture.cjs');
const engine=process.argv.find(arg=>arg.startsWith('--engine='))?.slice(9)||'builtin';
if(engine==='native'&&!process.versions.electron){const child=cp.spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{cwd:fixture.repository,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:120000});process.exit(child.status??1);}
const json=JSON.stringify;
const preserved=['sales_order','sales_order_item','order_payment','order_payment_item_allocation','customer_commission_ledger','customer_commission_adjustment','customer_commission_account','customer','goods','finance_transaction','financial_adjustment','business_no_counter'];
const atomic=[...preserved,'commission_allocation_correction','commission_return_state','historical_repair','audit_log','dashboard_revision','cloud_dashboard_outbox','local_mutation_receipt'];
function seed(db){
 const adapter={run(sql,params={}){return Object.keys(params).length?db.prepare(sql).run(params):db.exec(sql);}};
 const rows=(_db,sql,params={})=>Object.keys(params).length?db.prepare(sql).all(params):db.prepare(sql).all();
 const scalar=(_db,sql,params={},fallback=null)=>Object.values(rows(_db,sql,params)[0]||{})[0]??fallback;
 db.exec('BEGIN');let seeded;
 try{seeded=require('./legacy-commission-backfill-test.cjs').seedFixture(adapter,rows,scalar);
  db.prepare('INSERT OR IGNORE INTO dashboard_revision(id,revision,updated_at) VALUES(1,0,?)').run('2026-01-01T00:00:00.000Z');
  const stable=seeded.records.at(-1),orderRow=db.prepare('SELECT * FROM sales_order WHERE id=?').get(stable.orderId),order=JSON.parse(orderRow.payload_json);
  const paymentRow=db.prepare('SELECT * FROM order_payment WHERE id=?').get(stable.paymentId),record=JSON.parse(paymentRow.payload_json);
  const itemRow=db.prepare('SELECT * FROM sales_order_item WHERE order_id=?').get(stable.orderId),first={...order.items[0],unitPrice:42000,amount:42000},second={...first,lineId:stable.orderNo+':2'};
  const allocations=[first,second].map(item=>({...record.allocations[0],orderLineId:item.lineId,paymentAmount:42000,commissionBase:42000,commissionAmount:2100,commissionEarned:2100,commissionDeferred:2100}));
  const nextRecord={...record,allocations};db.prepare('UPDATE sales_order SET quantity=2,payload_json=? WHERE id=?').run(json({...order,quantity:2,items:[first,second],paymentRecords:[nextRecord]}),stable.orderId);
  db.prepare('UPDATE order_payment SET payload_json=? WHERE id=?').run(json(nextRecord),stable.paymentId);
  const originalAudit=JSON.parse(db.prepare('SELECT payload_json FROM audit_log WHERE id=?').get(stable.auditId).payload_json);
  const originalRecord={...originalAudit.detail.paymentRecord,allocations};
  const originalAfter={...originalAudit.after,paymentRecords:[originalRecord]};
  db.prepare('UPDATE audit_log SET payload_json=? WHERE id=?').run(json({...originalAudit,detail:{...originalAudit.detail,paymentRecord:originalRecord},after:originalAfter,afterJson:json(originalAfter)}),stable.auditId);
  db.prepare('UPDATE sales_order_item SET unit_price=42000,amount=42000,payload_json=? WHERE id=?').run(json(first),itemRow.id);
  db.prepare('INSERT INTO sales_order_item(order_id,order_no,line_index,line_id,goods_id,item_name,quantity,unit_price,amount,customer_commission_rate,commission_rule_version_id,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(stable.orderId,stable.orderNo,2,second.lineId,second.goodsId,second.itemName,1,42000,42000,.05,paymentRow.commission_rule_version_id,json(second));
  const alloc=db.prepare('SELECT * FROM order_payment_item_allocation WHERE payment_id=?').get(stable.paymentId);
  db.prepare('UPDATE order_payment_item_allocation SET payment_amount=42000,commission_base=42000,commission_amount=2100,commission_earned=2100,commission_deferred=2100,payload_json=? WHERE id=?').run(json(allocations[0]),alloc.id);
  db.prepare('INSERT INTO order_payment_item_allocation(payment_id,order_id,order_no,order_line_id,goods_id,item_name,payment_amount,commission_base,customer_commission_rate,commission_rule_version_id,commission_amount,commission_earned,commission_deferred,commission_calculation_json,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(stable.paymentId,stable.orderId,stable.orderNo,second.lineId,second.goodsId,second.itemName,42000,42000,.05,paymentRow.commission_rule_version_id,2100,2100,2100,alloc.commission_calculation_json,json(allocations[1]));
  // A fully represented ledger link must not conceal the 1000/950 header conflict.
  const conflict=seeded.records[1];db.prepare('UPDATE customer_commission_ledger SET payment_id=? WHERE id=?').run(conflict.paymentId,conflict.ledgerId);
  const nonzero=seeded.records[4];db.prepare('UPDATE customer_commission_ledger SET payment_id=? WHERE id=?').run(nonzero.paymentId,nonzero.ledgerId);
  const returned={returnNo:'RT-ZERO-REVIEW-NONZERO',sourceOrderNo:nonzero.orderNo,customer:db.prepare('SELECT customer FROM sales_order WHERE id=?').get(nonzero.orderId).customer,items:[{sourceOrderLineId:nonzero.orderNo+':1',quantity:1,amount:2000}]};
  db.prepare('INSERT INTO return_order(return_no,source_order_no,customer,return_date,payload_json) VALUES(?,?,?,?,?)').run(returned.returnNo,returned.sourceOrderNo,returned.customer,'2026-08-10 10:00:00',json(returned));
  db.exec('COMMIT');return {...seeded,stable,conflict,nonzero};
 }catch(error){db.exec('ROLLBACK');throw error;}
}
(async()=>{
 let f,failure;const checks=[],report={name:'history-repair-zero-review-independent',engine,directory:fixture.fixtureDirectory('zero-review-report'),gui:false,checks};
 const stability=fixture.captureStability(['src/store.js','src/store/history-repair.js','src/store/legacy-commission-backfill.js'],['history-repair-zero-review-independent-test.cjs','legacy-commission-backfill-test.cjs','facade-worker-fixture.cjs','observed-worker-adapter.cjs']);
 try{
  f=await require('./facade-worker-fixture.cjs').createFixture({engine,money2:false});report.directory=f.directory;report.sourceSha256=f.sourceSha256;
  const DatabaseSync=require('node:sqlite').DatabaseSync;
  const raw=callback=>{const db=new DatabaseSync(f.file);try{return callback(db);}finally{db.close();}};
  const seeded=raw(seed),source=()=>({expectedSourceRevision:Number(f.rows('SELECT revision FROM dashboard_revision WHERE id=1')[0].revision),expectedSourceGeneration:f.rows("SELECT value FROM app_meta WHERE key='ledger_generation'")[0].value});
  const repair=(name,payload)=>{report.lastRequest={name,issueKey:payload.issueKey,previewId:payload.previewId};return f.invoke('mutateHistoryRepairInDatabase',name,{...f.actor,historyRepairAuthorized:true,...payload});};
  const preview=(id,extra={})=>repair('desktop-history-repair-preview',{issueKey:'return-commission:'+id,...source(),...extra});
  const confirm=(p,extra={})=>repair('desktop-history-repair-confirm',{previewId:p.previewId,evidenceHash:p.evidenceHash,expectedSourceGeneration:source().expectedSourceGeneration,...extra});
  const beforeConflict=f.books(atomic),conflicted=await preview(seeded.conflict.orderId);assert.equal(conflicted.canApply,false);assert.equal(conflicted.proposal,null);assert.match(conflicted.reason,/付款|台账|旧版|佣金/);
  assert.deepEqual(f.books(preserved),Object.fromEntries(preserved.map(t=>[t,beforeConflict[t]])));assert.equal(f.rows('SELECT COUNT(*) AS n FROM commission_allocation_correction WHERE order_id=?',[seeded.conflict.orderId])[0].n,0);checks.push({name:'1000 payment header versus 950 ledger cannot become a zero-delta shadow correction',passed:true});
  const denied=await assert.rejects(preview(seeded.stable.orderId,{historyRepairAuthorized:false}),{code:'FORBIDDEN'});void denied;
  await assert.rejects(preview(seeded.stable.orderId,{expectedSourceGeneration:'wrong-ledger'}));await assert.rejects(preview(seeded.stable.orderId,{expectedSourceRevision:source().expectedSourceRevision+1}));
  const stableAudit=f.rows('SELECT * FROM audit_log WHERE id=?',[seeded.stable.auditId])[0],stableOrder=f.rows('SELECT payload_json FROM sales_order WHERE id=?',[seeded.stable.orderId])[0],stableAllocation=f.rows('SELECT * FROM order_payment_item_allocation WHERE payment_id=? ORDER BY id',[seeded.stable.paymentId])[0];
  const refuseEvidence=async(name,change,restore)=>{raw(change);try{const changed=f.books(preserved),result=await preview(seeded.stable.orderId);assert.equal(result.canApply,false,name);assert.equal(result.proposal,null,name);assert.deepEqual(f.books(preserved),changed,name+' must not change source financial tables');assert.equal(f.rows('SELECT COUNT(*) AS n FROM commission_allocation_correction WHERE order_id=?',[seeded.stable.orderId])[0].n,0,name+' must not create new allocation evidence');}finally{raw(restore);}};
  await refuseEvidence('missing original collection audit',db=>db.prepare("UPDATE audit_log SET action='fixture-missing-original' WHERE id=?").run(seeded.stable.auditId),db=>db.prepare('UPDATE audit_log SET action=? WHERE id=?').run(stableAudit.action,seeded.stable.auditId));
  const duplicateAuditId=1000000+seeded.stable.auditId,auditFields=Object.keys(stableAudit);
  await refuseEvidence('nonunique original collection audit',db=>db.prepare('INSERT INTO audit_log('+auditFields.join(',')+') VALUES('+auditFields.map(()=>'?').join(',')+')').run(...auditFields.map(field=>field==='id'?duplicateAuditId:stableAudit[field])),db=>db.prepare('DELETE FROM audit_log WHERE id=?').run(duplicateAuditId));
  const changedAudit=JSON.parse(stableAudit.payload_json);changedAudit.afterJson=json({...changedAudit.after,paymentRecords:changedAudit.after.paymentRecords.map(record=>({...record,allocations:record.allocations.slice(0,1)}))});
  await refuseEvidence('conflicting immutable original allocation copies',db=>db.prepare('UPDATE audit_log SET payload_json=? WHERE id=?').run(json(changedAudit),seeded.stable.auditId),db=>db.prepare('UPDATE audit_log SET payload_json=? WHERE id=?').run(stableAudit.payload_json,seeded.stable.auditId));
  for(const badLine of [undefined,'undefined']){const changedOrder=JSON.parse(stableOrder.payload_json);changedOrder.items[0].lineId=badLine;await refuseEvidence('missing or literal undefined original line identity '+String(badLine),db=>db.prepare('UPDATE sales_order SET payload_json=? WHERE id=?').run(json(changedOrder),seeded.stable.orderId),db=>db.prepare('UPDATE sales_order SET payload_json=? WHERE id=?').run(stableOrder.payload_json,seeded.stable.orderId));}
  await refuseEvidence('SQL allocation line disagrees with original snapshot',db=>db.prepare("UPDATE order_payment_item_allocation SET order_line_id='fixture-wrong-source-line' WHERE id=?").run(stableAllocation.id),db=>db.prepare('UPDATE order_payment_item_allocation SET order_line_id=? WHERE id=?').run(stableAllocation.order_line_id,stableAllocation.id));
  const frozenRule=f.rows('SELECT commission_rule_snapshot_json FROM sales_order WHERE id=?',[seeded.stable.orderId])[0].commission_rule_snapshot_json;
  await refuseEvidence('missing original SQL frozen rule cannot use the current rule',db=>db.prepare('UPDATE sales_order SET commission_rule_snapshot_json=NULL WHERE id=?').run(seeded.stable.orderId),db=>db.prepare('UPDATE sales_order SET commission_rule_snapshot_json=? WHERE id=?').run(frozenRule,seeded.stable.orderId));
  const differentRule=JSON.parse(stableOrder.payload_json);differentRule.commissionRuleSnapshot.fulfillmentType='wallet';
  await refuseEvidence('compatibility rule differs from original SQL frozen rule',db=>db.prepare('UPDATE sales_order SET payload_json=? WHERE id=?').run(json(differentRule),seeded.stable.orderId),db=>db.prepare('UPDATE sales_order SET payload_json=? WHERE id=?').run(stableOrder.payload_json,seeded.stable.orderId));
  checks.push({name:'missing, duplicate or conflicting original audit and missing or mismatched original line identity cannot manufacture zero review evidence',passed:true});
  const p=await preview(seeded.stable.orderId);assert.equal(p.canApply,true);assert.equal(p.proposal.money,false);assert.equal(p.proposal.metadataOnly,true);assert.equal(p.proposal.corrections.length,2);for(const field of ['earnedDelta','instantDelta','walletLedgerDelta','deferredDelta','balanceDelta','recoveryDelta','returnCreditAdjustment'])assert(Number.isSafeInteger(p.proposal[field])&&p.proposal[field]===0,field+' must be an explicit integer zero');
  for(const conflict of [{orderId:seeded.stable.orderId,earned:2101,name:'existing same-order allocation amounts conflict'},{orderId:seeded.conflict.orderId,earned:2100,name:'same event and line metadata belongs to another order'}]){
   const line=seeded.stable.orderNo+':1';raw(db=>db.prepare('INSERT INTO commission_allocation_correction(payment_event_key,order_line_id,order_id,repair_id,earned_amount,instant_amount,wallet_amount,deferred_amount,recovery_amount) VALUES(?,?,?,?,?,0,0,2100,0)').run(seeded.stable.eventKey,line,conflict.orderId,p.previewId,conflict.earned));
   try{const tables=[...preserved,'commission_allocation_correction','commission_return_state'],changed=f.books(tables),r=await preview(seeded.stable.orderId);assert.equal(r.canApply,false,conflict.name);assert.equal(r.proposal,null,conflict.name);assert.deepEqual(f.books(tables),changed,conflict.name+' must preserve the existing metadata and source');}
   finally{raw(db=>db.prepare('DELETE FROM commission_allocation_correction WHERE payment_event_key=? AND order_line_id=?').run(seeded.stable.eventKey,line));}
  }
  checks.push({name:'existing inconsistent metadata and foreign-order event/line collision reject before any UPSERT can overwrite them',passed:true});
  const saved=f.rows('SELECT * FROM historical_repair WHERE id=?',[p.previewId])[0],invalidBefore=f.books(atomic);
  await assert.rejects(confirm(p,{expectedSourceGeneration:'wrong-ledger'}));await assert.rejects(confirm(p,{evidenceHash:'forged'}));assert.deepEqual(f.books(atomic),invalidBefore);
  raw(db=>db.prepare('UPDATE dashboard_revision SET revision=revision+1 WHERE id=1').run());const staleBefore=f.books(atomic);await assert.rejects(confirm(p));assert.deepEqual(f.books(atomic),staleBefore);raw(db=>db.prepare('UPDATE dashboard_revision SET revision=? WHERE id=1').run(saved.source_revision));
  raw(db=>db.prepare('UPDATE historical_repair SET source_amount_format_version=2 WHERE id=?').run(p.previewId));const formatBefore=f.books(atomic);await assert.rejects(confirm(p));assert.deepEqual(f.books(atomic),formatBefore);raw(db=>db.prepare('UPDATE historical_repair SET source_amount_format_version=? WHERE id=?').run(saved.source_amount_format_version,p.previewId));
  raw(db=>db.prepare('UPDATE historical_repair SET proposal_json=? WHERE id=?').run(json({...JSON.parse(saved.proposal_json),money:false,earnedDelta:99}),p.previewId));const forgedBefore=f.books(atomic);await assert.rejects(confirm(p));assert.deepEqual(f.books(atomic),forgedBefore);raw(db=>db.prepare('UPDATE historical_repair SET proposal_json=? WHERE id=?').run(saved.proposal_json,p.previewId));
  checks.push({name:'denied authority, stale source, switched format, wrong ledger and false zero-delta proposal cannot mutate business or review metadata',passed:true});
  raw(db=>db.exec("CREATE TRIGGER fixture_zero_review_second_metadata BEFORE INSERT ON commission_allocation_correction WHEN NEW.order_line_id='"+seeded.stable.orderNo+":2' BEGIN SELECT RAISE(ABORT,'Controlled second metadata row failure'); END"));
  const faultBefore=f.books(atomic);await assert.rejects(confirm(p),/Controlled second metadata row failure/);assert.deepEqual(f.books(atomic),faultBefore);raw(db=>db.exec('DROP TRIGGER fixture_zero_review_second_metadata'));
  checks.push({name:'failure on the second metadata row rolls back the first correction, targets, history, audit, receipt and revision',passed:true});
  const beforeApply=f.books(preserved),beforeMeta=f.books(['commission_allocation_correction','commission_return_state','audit_log']);const applied=await confirm(p);
  assert.equal(applied.money,false);assert.equal(applied.metadataOnly,true);assert(!applied.ledgerId);assert(!applied.adjustmentNo);assert.deepEqual(f.books(preserved),beforeApply);
  assert.equal(f.books(['commission_allocation_correction']).commission_allocation_correction.count,beforeMeta.commission_allocation_correction.count+2);assert.equal(f.books(['commission_return_state']).commission_return_state.count,beforeMeta.commission_return_state.count+2);assert.equal(f.books(['audit_log']).audit_log.count,beforeMeta.audit_log.count+1);
  assert.equal(f.rows('SELECT status FROM historical_repair WHERE id=?',[p.previewId])[0].status,'applied');
  const correction=f.rows('SELECT earned_amount,deferred_amount FROM commission_allocation_correction WHERE order_id=? ORDER BY order_line_id',[seeded.stable.orderId]);assert.deepEqual(correction,[{earned_amount:2100,deferred_amount:2100},{earned_amount:2100,deferred_amount:2100}]);
  const backups=f.backupEvents().filter(e=>e.phase==='backup-enter');assert(backups.length);assert(backups.every(e=>e.readonly===true&&e.inTransaction===false));
  const currentIssues=await f.invoke('queryDatabaseList',{module:'historicalRepairIssues',historyRepairAuthorized:true,filters:{search:seeded.stable.orderNo},page:1,pageSize:50});assert(!currentIssues.rows.some(row=>row.issueKey==='return-commission:'+seeded.stable.orderId));
  checks.push({name:'zero-delta confirmation updates verified allocation and return metadata without any financial ledger, adjustment, account or amount write',passed:true});
  const replayBefore=f.books(atomic),replayed=await confirm(p);assert.equal(replayed.alreadyApplied,true);const replayAfter=f.books(atomic);for(const table of atomic.filter(t=>t!=='local_mutation_receipt'))assert.deepEqual(replayAfter[table],replayBefore[table]);
  checks.push({name:'zero review confirmation replay does not duplicate metadata or revive old financial patches',passed:true});
  const n=await preview(seeded.nonzero.orderId);assert.equal(n.canApply,true);assert.equal(n.proposal.money,true);assert.equal(n.proposal.earnedDelta,-100);const nonzeroBefore=f.books(atomic);await assert.rejects(confirm(n,{confirmAmounts:false}));assert.deepEqual(f.books(atomic),nonzeroBefore);
  const nonzeroApplied=await confirm(n,{confirmAmounts:true});assert.equal(nonzeroApplied.money,true);assert.equal(f.books(['customer_commission_ledger']).customer_commission_ledger.count,nonzeroBefore.customer_commission_ledger.count+1);assert.equal(f.books(['customer_commission_adjustment']).customer_commission_adjustment.count,nonzeroBefore.customer_commission_adjustment.count+1);assert.equal(f.rows('SELECT earned_amount FROM customer_commission_ledger WHERE id=?',[nonzeroApplied.ledgerId])[0].earned_amount,-100);
  checks.push({name:'a real nonzero return still requires explicit amounts and posts one corrective ledger and adjustment',passed:true});
  const realSource=process.argv.find(arg=>arg.startsWith('--real-source='))?.slice(14);
  if(realSource){
   const originalHash=fixture.hash(fs.readFileSync(realSource));await f.store.closeStoreWorkers({timeoutMs:15000});
   assert.equal(path.resolve(path.dirname(f.file)),path.resolve(f.directory,'data'),'Only the owned fixture database may be replaced');
   // A copied database must never inherit the unrelated old fixture WAL.
   for(const suffix of ['-wal','-shm'])if(fs.existsSync(f.file+suffix))fs.unlinkSync(f.file+suffix);
   fs.copyFileSync(realSource,f.file);assert.equal(fixture.hash(fs.readFileSync(f.file)),originalHash);
   const sealedGeneration=source().expectedSourceGeneration;fs.writeFileSync(path.join(f.directory,'release.json'),json({dataContract:require('../src/shared/update-data-contract').contractForMode('v2')}));await f.store.startStoreWorkers();assert.equal(source().expectedSourceGeneration,sealedGeneration,'The copied source generation must survive the fixture restart');
   const realIssues=await f.invoke('queryDatabaseList',{module:'historicalRepairIssues',historyRepairAuthorized:true,page:1,pageSize:50}),realBefore=f.books(preserved);
   const smoke=await repair('desktop-history-repair-preview',{issueKey:'legacy-commission-backfill:136',...source()}),grace=await repair('desktop-history-repair-preview',{issueKey:'legacy-commission-backfill:16',...source()});assert.equal(smoke.canApply,false);assert.equal(grace.canApply,false);
   const invalidOrders=[];for(const id of [33,35,39]){const r=await preview(id);assert.equal(r.canApply,false);invalidOrders.push({id,reason:r.reason});}
   assert.deepEqual(f.books(preserved),realBefore);
   const realZero=await preview(30);assert.equal(realZero.canApply,true);assert.equal(realZero.proposal.metadataOnly,true);const zeroBefore=f.books(preserved),zeroConfirmed=await confirm(realZero);assert.equal(zeroConfirmed.metadataOnly,true);assert.deepEqual(f.books(preserved),zeroBefore);
   const stillLegacy=await repair('desktop-history-repair-preview',{issueKey:'legacy-commission-backfill:23',...source()});assert.equal(stillLegacy.canApply,true);assert.equal(stillLegacy.proposal.money,true);
   const financialTables=['customer_commission_adjustment','customer_commission_account','customer','goods','finance_transaction','financial_adjustment','business_no_counter'],financialBefore=f.books(financialTables),expectedLedger=f.rows('SELECT * FROM customer_commission_ledger ORDER BY id'),legacyApplied=[];
   for(const ledgerId of [17,18,19,23,25,28]){const current=await repair('desktop-history-repair-preview',{issueKey:'legacy-commission-backfill:'+ledgerId,...source()});assert.equal(current.canApply,true,'The sealed evidence must still support legacy '+ledgerId);assert.equal(current.proposal.money,true);
    for(const change of current.proposal.ledgerLinkChanges||[]){const expected=expectedLedger.find(entry=>entry.id===change.id);assert(expected,'The original ledger row must exist');assert.equal(expected.payment_id,change.paymentIdBefore);assert(Number.isSafeInteger(change.paymentIdAfter)&&change.paymentIdAfter>0);expected.payment_id=change.paymentIdAfter;}
    const result=await confirm(current,{confirmAmounts:true});legacyApplied.push({ledgerId,orderNo:current.proposal.orderNo,paymentId:current.proposal.paymentId,money:result.money});assert.deepEqual(f.books(financialTables),financialBefore,'Legacy reconstruction must preserve every financial/account row');assert.deepEqual(f.rows('SELECT * FROM customer_commission_ledger ORDER BY id'),expectedLedger,'Only the exact proved ledger identity changes may be applied; amounts, snapshots and rights remain unchanged');}
   const remaining=[];for(const issue of realIssues.rows){if(issue.issueKey==='return-commission:30'||issue.kind==='legacy-commission-backfill'&&[17,18,19,23,25,28].includes(Number(issue.issueKey.split(':')[1])))continue;const current=await repair('desktop-history-repair-preview',{issueKey:issue.issueKey,...source()});remaining.push({issueKey:issue.issueKey,businessNo:issue.businessNo,kind:issue.kind,canApply:current.canApply,metadataOnly:current.proposal?.metadataOnly===true,money:current.proposal?.money===true,reason:current.reason});}
   assert.equal(fixture.hash(fs.readFileSync(realSource)),originalHash);report.realSource={sha256:originalHash,pendingCount:realIssues.total,blockedOrders:invalidOrders,zeroConfirmedOrderId:30,legacyApplied,remainingAfterReconstruction:remaining,financialAmountsAndAccountsUnchanged:true,ledgerIdentityChangesOnly:true,sourceUnchanged:true};
   checks.push({name:'the sealed real source reproduces mismatched ALIMAT rejections while preserving Smoke and Grace gates and original file',passed:true});
  }
  report.checks=checks;report.assertionsCompleted=true;f.assertSourcePreserved();
 }catch(error){failure=error;}finally{await fixture.finalize(report,failure,()=>f?.close(),stability);}
})().catch(error=>fixture.failEarly(error,'history-repair-zero-review-independent'));
