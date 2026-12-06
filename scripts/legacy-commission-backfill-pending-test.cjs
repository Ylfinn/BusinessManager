'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),cp=require('node:child_process');
const fixture=require('./store-source-fixture.cjs'),native=require('../src/store/backup-native');
const engine=process.argv.find(arg=>arg.startsWith('--engine='))?.slice(9)||(process.argv.includes('--native')?'native':'builtin');
if(engine==='native'&&!process.versions.electron){
  const child=cp.spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {cwd:fixture.repository,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:60000});process.exit(child.status??1);
}
(async()=>{
  let f,failure;const checks=[],stability=fixture.captureStability(['src/store/history-repair.js','src/store/legacy-commission-backfill.js'],['legacy-commission-backfill-test.cjs']);
  const report={name:'legacy-commission-backfill-pending',engine,directory:fixture.fixtureDirectory('legacy-backfill-pending-report'),gui:false};
  try{
    f=await require('./facade-worker-fixture.cjs').createFixture({engine,money2:false});report.directory=f.directory;
    const raw=new (require('node:sqlite').DatabaseSync)(f.file);
    const db={run(sql,params){return params?raw.prepare(sql).run(params):raw.exec(sql);},close(){raw.close();}};
    const seedRows=(_db,sql,params={})=>raw.prepare(sql).all(params).map(row=>({...row}));
    const seedScalar=(_db,sql,params={},fallback=null)=>Object.values(seedRows(_db,sql,params)[0]||{})[0]??fallback;
    let seeded;
    try{
      db.run('BEGIN');seeded=require('./legacy-commission-backfill-test.cjs').seedFixture(db,seedRows,seedScalar);
      db.run('DELETE FROM audit_log WHERE id=$id',{$id:seeded.focus.auditId});db.run('COMMIT');
    }catch(error){try{db.run('ROLLBACK');}catch{}throw error;}finally{db.close();}
    const focus=seeded.focus,issueKey='legacy-commission-backfill:'+focus.ledgerId;
    const list=()=>f.invoke('queryDatabaseList',{module:'historicalRepairIssues',filters:{search:focus.orderNo},page:1,pageSize:20,historyRepairAuthorized:true});
    assert((await list()).rows.some(row=>row.issueKey===issueKey));
    const preview=await f.invoke('mutateHistoryRepairInDatabase','desktop-history-repair-preview',{issueKey,historyRepairAuthorized:true,...f.actor});
    assert.equal(preview.canApply,true);assert.equal(preview.proposal.money,false);assert.equal(preview.proposal.paymentChanges.length,0);assert.equal(preview.proposal.ledgerLinkChanges.length,1);
    checks.push({name:'missing original receipt audit permits only the uniquely proven payment association',passed:true});
    const request={previewId:preview.previewId,evidenceHash:preview.evidenceHash,historyRepairAuthorized:true,...f.actor};
    const applied=await f.invoke('mutateHistoryRepairInDatabase','desktop-history-repair-confirm',request);
    assert.equal(applied.alreadyApplied,false);assert.equal(applied.ledgerLinkChangeCount,1);
    assert.equal(f.rows('SELECT payment_id FROM customer_commission_ledger WHERE id=?',[focus.ledgerId])[0].payment_id,focus.paymentId);
    assert.equal(f.rows('SELECT commission_earned FROM order_payment WHERE id=?',[focus.paymentId])[0].commission_earned,1000);
    assert.equal(f.rows('SELECT earned_amount FROM customer_commission_ledger WHERE id=?',[focus.ledgerId])[0].earned_amount,950);
    assert.equal(f.rows('SELECT status FROM historical_repair WHERE id=?',[preview.previewId])[0].status,'applied');
    assert((await list()).rows.some(row=>row.issueKey===issueKey),'an applied link-only record must never conceal a remaining amount discrepancy');
    checks.push({name:'applied repair history coexists with the same live monetary discrepancy',passed:true});
    const second=await f.invoke('mutateHistoryRepairInDatabase','desktop-history-repair-preview',{issueKey,historyRepairAuthorized:true,...f.actor});
    assert.equal(second.canApply,false);assert.equal(second.proposal,null);assert.match(second.reason,/原始收款审计|历史佣金金额/);
    const tables=['sales_order','sales_order_item','order_payment','order_payment_item_allocation','customer_commission_ledger','customer','goods','finance_transaction','historical_repair','audit_log','dashboard_revision','cloud_dashboard_outbox','business_no_counter'];
    const before=f.books(tables),receiptBefore=f.books(['local_mutation_receipt']);
    const replay=await f.invoke('mutateHistoryRepairInDatabase','desktop-history-repair-confirm',request);
    assert.equal(replay.alreadyApplied,true);assert.deepEqual(f.books(tables),before);
    const receiptAfter=f.books(['local_mutation_receipt']);assert([receiptBefore.local_mutation_receipt.count,receiptBefore.local_mutation_receipt.count+1].includes(receiptAfter.local_mutation_receipt.count));
    assert((await list()).rows.some(row=>row.issueKey===issueKey));
    checks.push({name:'new preview remains blocked and old confirmation retry changes no business, audit, dashboard or evidence',passed:true});
    const complete=seeded.records[2],completeKey='legacy-commission-backfill:'+complete.ledgerId;
    const completePreview=await f.invoke('mutateHistoryRepairInDatabase','desktop-history-repair-preview',{issueKey:completeKey,historyRepairAuthorized:true,...f.actor});assert.equal(completePreview.proposal.money,true);
    await f.invoke('mutateHistoryRepairInDatabase','desktop-history-repair-confirm',{previewId:completePreview.previewId,evidenceHash:completePreview.evidenceHash,confirmAmounts:true,historyRepairAuthorized:true,...f.actor});
    const finalList=await f.invoke('queryDatabaseList',{module:'historicalRepairIssues',filters:{search:complete.orderNo},page:1,pageSize:20,historyRepairAuthorized:true});
    assert(!finalList.rows.some(row=>row.issueKey===completeKey),'a fully repaired candidate disappears because its authoritative values agree');
    checks.push({name:'fully repaired candidate disappears through the live candidate SQL rather than saved-history suppression',passed:true});
    report.checks=checks;report.issueKey=issueKey;report.previewId=preview.previewId;report.assertionsCompleted=true;
  }catch(error){failure=error;}finally{await fixture.finalize(report,failure,()=>f?.close(),stability);}
})().catch(error=>fixture.failEarly(error,'legacy-commission-backfill-pending'));
