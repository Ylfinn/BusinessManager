'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('--native')&&!process.versions.electron){
  const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});process.exit(r.status??1);
}
const native=require('../src/store/backup-native'),commission=require('../src/store/customer-commission');
const nativeMode=process.argv.includes('--native');
(async()=>{
  let buyer,goods,versionId;
  const fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native:nativeMode,completeOnboarding:true,
    beforeMigration:async store=>{
      const actor={actor:'admin'},act=(name,p)=>store.mutateActionInDatabase(name,{...p,...actor});
      const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
      await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Historical product rate',
        currencyCode:'NGN',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
      await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
      versionId=draft.versionId;
      await act('desktop-sales-rep-save',{name:'Legacy setup representative',baseSalary:0,commissionRate:0});
      buyer=await act('desktop-customer-save',{name:'Legacy setup buyer',salesRep:'Legacy setup representative',returnBalance:0,commissionBalance:0});
      const category=await act('desktop-goods-category-save',{name:'Legacy setup goods'});
      goods=await act('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:1200,stock:10,customerCommissionRate:0.05});
      await store.mutateDesktopOrderCreateInDatabase({customer:buyer.name,items:[{goodsId:goods.id,quantity:1}],...actor});
      const db=native.openNativeDatabase(store.getSqliteStorePath());
      try{
        db.run("UPDATE commission_rule SET code='unused-legacy-fixture' WHERE code='legacy-product-rate-monthly'");
        db.run("UPDATE commission_rule SET code='legacy-product-rate-monthly' WHERE id=(SELECT rule_id FROM commission_rule_version WHERE id=$id)",{$id:versionId});
        const settings=JSON.parse(native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'"));
        delete settings.commissionSetup;delete settings.commissionSetupsByCurrency;
        db.run("UPDATE app_meta SET value=$value WHERE key='settings_json'",{$value:JSON.stringify(settings)});
      }finally{db.close();}
      return {};
    }});
  const db=native.openNativeDatabase(fixture.file);
  const tables=['commission_rule','commission_rule_version','commission_rule_assignment','sales_order','sales_order_item','order_payment','goods','customer'];
  const capture=()=>Object.fromEntries(tables.map(table=>[table,native.sqlRows(db,'SELECT * FROM '+native.quoted(table)+' ORDER BY id')]));
  let before,checks=0;
  try{
    assert.equal(commission.commissionSetupState(db).status,'pending','V2 must require an explicit legacy confirmation');
    before=capture();const originalSettings=native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'");
    const diagnosis=commission.diagnoseBlockedCommissionSetup(db);
    assert.equal(diagnosis.proposal.legacyConfirmation,true);assert.equal(diagnosis.proposal.versionId,versionId);
    assert.deepEqual(capture(),before);assert.equal(native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'"),originalSettings);
    const reject=sql=>{db.run('BEGIN');try{db.run(sql);assert.equal(commission.diagnoseBlockedCommissionSetup(db).proposal,null);checks++;}finally{db.run('ROLLBACK');}};
    reject("UPDATE commission_rule_assignment SET effective_from='2999-01-01' WHERE id="+diagnosis.evidence.assignment.id);
    reject("UPDATE commission_rule_assignment SET effective_to='1900-01-01' WHERE id="+diagnosis.evidence.assignment.id);
    reject("UPDATE commission_rule SET code='unverified-custom-rule' WHERE code='legacy-product-rate-monthly'");
    reject("UPDATE commission_rule_version SET status='draft' WHERE id="+versionId);
    reject("UPDATE app_meta SET value=json_set(value,'$.commissionSetup.status','pending') WHERE key='settings_json'");
    reject("UPDATE app_meta SET value=json_set(value,'$.commissionSetup.status','draft') WHERE key='settings_json'");
  }finally{db.close();}
  const store=fixture.store,actor={actor:'admin',actorId:1,historyRepairAuthorized:true};
  await assert.rejects(store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...actor,historyRepairAuthorized:false,issueKey:'commission-setup:1'}),{code:'FORBIDDEN'});
  await assert.rejects(store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...actor,issueKey:'commission-setup:1',expectedSourceGeneration:'another-ledger'}));
  const preview=await store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...actor,issueKey:'commission-setup:1'});
  assert(preview.canApply);assert(preview.proposal.legacyConfirmation);assert.equal(preview.proposal.money,false);
  await assert.rejects(store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{...actor,issueKey:'commission-setup:1',expectedSourceRevision:preview.sourceRevision+1}));
  const applied=await store.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...actor,previewId:preview.previewId,evidenceHash:preview.evidenceHash});
  assert(applied.legacyConfirmation);assert(fs.existsSync(applied.backupPath));
  const read=native.openNativeDatabase(fixture.file,{readonly:true});
  try{
    assert.equal(commission.commissionSetupState(read).status,'confirmed');assert.equal(commission.commissionSetupState(read).confirmedVersionId,versionId);
    assert.doesNotThrow(()=>commission.assertCommissionSetupReady(read));
    for(const table of tables)assert.deepEqual(native.sqlRows(read,'SELECT * FROM '+native.quoted(table)+' ORDER BY id'),before[table],table+' must retain all historical facts');
  }finally{read.close();}
  const repeated=await store.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...actor,previewId:preview.previewId,evidenceHash:preview.evidenceHash});
  assert(repeated.alreadyApplied,'Confirmation retries must only return the saved receipt');
  const order=await store.mutateDesktopOrderCreateInDatabase({customer:buyer.name,items:[{goodsId:goods.id,quantity:1}],actor:'admin'});
  assert(order.order.orderNo,'Explicit legacy confirmation must allow normal V2 business');
  console.log('LEGACY_COMMISSION_SETUP_PASS',JSON.stringify({driver:nativeMode?'native':'builtin',checks,versionId,historyPreserved:true,evidence:fixture.root}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
