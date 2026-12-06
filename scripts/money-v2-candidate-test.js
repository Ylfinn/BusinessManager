const assert=require('node:assert/strict'),fs=require('node:fs');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
(async()=>{
  let original,physicalBytes;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native,beforeMigration:async store=>{
    const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin'});
    const category=await action('desktop-goods-category-save',{name:'Migration evidence'});
    await action('desktop-sales-rep-save',{name:'Rep',baseSalary:0,commissionRate:0});
    await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep'});
    const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Old dollar item',size:'8',color:'NATURE',originalPrice:12,stock:10});
    const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId:goods.id,quantity:2}],actor:'admin'})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:12,collection:true,actor:'admin'});
    const source=await store.captureMoneyMigrationSource();
    original=source.backup;physicalBytes=source.sourceDatabaseBytes;
    assert.equal(require('node:crypto').createHash('sha256').update(physicalBytes).digest('hex'),source.sourceDatabaseHash);
    return {};
  }});
  const before=JSON.stringify(original),{prepareMoneyCandidate}=require('../src/store/money-candidate');
  const result=await prepareMoneyCandidate(original,{confirmSingleCurrencyLegacy:true});
  assert.equal(result.state,'candidate-review');assert.equal(result.runtimeActivationReady,false);
  assert.equal(JSON.stringify(original),before,'candidate building must not mutate its original input');
  const db=new f.SQL.Database(fs.readFileSync(result.candidatePath));
  const scalar=(db,sql,params,fallback)=>Object.values(f.rows(db,sql,params)[0] || {})[0] ?? fallback;
  try {
    assert.equal(f.rows(db,'SELECT unit_price FROM sales_order_item')[0].unit_price,1200);
    assert.equal(f.rows(db,'SELECT amount FROM order_payment')[0].amount,1200);
    assert.equal(f.rows(db,'SELECT COUNT(*) AS count FROM sales_order')[0].count,1);
    assert.equal(f.rows(db,"SELECT COUNT(*) AS count FROM sales_order WHERE arrears_amount>0")[0].count,1);
    assert.equal(f.rows(db,'SELECT stock FROM goods')[0].stock,8);
    assert.equal(JSON.parse(f.rows(db,"SELECT value FROM app_state WHERE key='state'")[0].value).orders[0].orderAmount,2400);
    assert.deepEqual(f.rows(db,'PRAGMA foreign_key_check'),[]);
    assert.throws(()=>db.run('UPDATE goods SET stock=stock+1'),/MONEY_MAINTENANCE_WRITE_BLOCKED/);
    assert.equal(f.rows(db,'SELECT stock FROM goods')[0].stock,8,'candidate write guard preserves stock');
    assert.equal(f.rows(db,'SELECT task_id FROM money_migration_control')[0].task_id,result.taskId);
    assert.throws(()=>db.run('INSERT OR IGNORE INTO schema_migrations(version) VALUES(17)'),/view/);
    assert.throws(()=>require('../src/store/money-format').assertRuntimeMoneyFormat(db,scalar,{dbPath:result.candidatePath}),{code:'MONEY_FORMAT_UNSUPPORTED',reasonCode:'MONEY_MIGRATION_REVIEW_REQUIRED'});
    const path=require('node:path'),copy=path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'business-manager-money-v2-runtime-')),'copied-candidate.sqlite');
    fs.copyFileSync(result.candidatePath,copy,fs.constants.COPYFILE_EXCL);
    assert.throws(()=>require('../src/store/money-format').assertRuntimeMoneyFormat(db,scalar,{dbPath:copy}),{code:'MONEY_FORMAT_UNSUPPORTED',reasonCode:'MONEY_MIGRATION_REVIEW_REQUIRED'},'test capability must not bypass review status');
  } finally {db.close();}
  if(native) {
    const read=new (require('../vendor/native-sqlite/node_modules/better-sqlite3'))(result.candidatePath,{readonly:true});
    try {
      assert.equal(read.prepare('SELECT amount FROM order_payment').get().amount,1200);
      assert.equal(read.prepare('PRAGMA quick_check').get().quick_check,'ok');
      assert.equal(read.prepare("SELECT type FROM sqlite_master WHERE name='schema_migrations'").get().type,'view');
    } finally {read.close();}
  }
  const wrong=structuredClone(original);wrong.snapshot.checksum='invalid';
  await assert.rejects(prepareMoneyCandidate(wrong),{code:'MONEY_MIGRATION_CHECKSUM'});
  const {signSnapshot}=require('./fixtures/backup-integrity.cjs');
  const allTables=value=>Object.assign({},...Object.values(value.snapshot.modules).map(module=>module.tables));
  for(const [name,change,expected] of [
    ['missing-table',value=>{delete value.snapshot.modules.finance.tables.finance_transaction;},/关系表不完整/],
    ['unknown-column',value=>{allTables(value).order_payment[0].legacy_refund_amount=1234;},/字段无效/],
    ['outer-format',value=>{value.amountFormatVersion=2;value.minimumMoneyReaderVersion=2;},/重复换算/],
    ['row-format',value=>{allTables(value).order_payment[0].amount_format_version=2;},/重复换算/]
  ]) {
    const changed=structuredClone(original);change(changed);signSnapshot(changed.snapshot);
    await assert.rejects(prepareMoneyCandidate(changed,{confirmSingleCurrencyLegacy:true}),expected,name);
  }
  for(const field of ['cashAmount','allocations','paymentTenders','customerCommissionRate','commissionPeriod','recordedAction']) {
    const changed=structuredClone(original),tables=allTables(changed),row=tables.sales_order[0],parent=JSON.parse(row.payload_json);
    for(const order of [parent,changed.snapshot.data.orders[0]]) {
      if(field==='cashAmount')order.paymentRecords[0].cashAmount=999;
      else if(field==='customerCommissionRate')order.paymentRecords[0][field]=0.99;
      else if(field==='commissionPeriod')order.paymentRecords[0][field]='2000-01';
      else if(field==='recordedAction')order.paymentRecords[0][field]=false;
      else order.paymentRecords[0][field][0][field==='allocations'?'paymentAmount':'amount']=999;
    }
    row.payload_json=JSON.stringify(parent);signSnapshot(changed.snapshot);
    const rejected=await prepareMoneyCandidate(changed,{confirmSingleCurrencyLegacy:true});
    assert.equal(rejected.state,'review-required');assert.equal(rejected.candidatePath,undefined);
    assert(rejected.issues.some(issue=>issue.code==='MONEY_PAYMENT_SNAPSHOT_CONFLICT'),field);
  }
  for(const [table,column,value] of [['order_payment_item_allocation','order_line_id','nonexistent-line'],
    ['order_payment','pay_time','2000-01-01 00:00:00'],['order_payment','customer_commission_rate',0.99],['order_payment_tender','method','cash']]) {
    const changed=structuredClone(original);allTables(changed)[table][0][column]=value;signSnapshot(changed.snapshot);
    const rejected=await prepareMoneyCandidate(changed,{confirmSingleCurrencyLegacy:true});
    assert.equal(rejected.state,'review-required');assert.equal(rejected.candidatePath,undefined);
    assert(rejected.issues.some(issue=>issue.code==='MONEY_PAYMENT_SQL_CONFLICT' || issue.code==='MONEY_PAYMENT_LINE_CONFLICT'),`${table}.${column}`);
  }
  const unresolved=await prepareMoneyCandidate(original);
  assert.equal(unresolved.runtimeActivationReady,false);
  if(!unresolved.canConvert)assert.equal(unresolved.candidatePath,undefined);
  // A physical candidate preserves local-only security rows and deleted ID
  // high-water marks. These must never be reconstructed from business JSON.
  const physical=new f.SQL.Database(physicalBytes);
  physical.run("CREATE TABLE local_migration_test_secret(id INTEGER PRIMARY KEY,value TEXT NOT NULL)");
  physical.run("INSERT INTO local_migration_test_secret VALUES(1,'local-only-test-value')");
  physical.run("UPDATE sqlite_sequence SET seq=100000 WHERE name='sales_rep_salary_history'");
  const sourceBytes=Buffer.from(physical.export());physical.close();
  const sourceHash=require('node:crypto').createHash('sha256').update(sourceBytes).digest('hex');
  const physicalResult=await prepareMoneyCandidate(original,{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:sourceBytes,sourceDatabaseHash:sourceHash});
  assert.equal(physicalResult.preservesLocalDatabaseState,true);
  assert.equal(physicalResult.sourceDatabaseHash,sourceHash);
  const physicalCandidate=new f.SQL.Database(fs.readFileSync(physicalResult.candidatePath));
  try {
    assert.equal(f.rows(physicalCandidate,'SELECT value FROM local_migration_test_secret')[0].value,'local-only-test-value');
    assert.equal(f.rows(physicalCandidate,"SELECT seq FROM sqlite_sequence WHERE name='sales_rep_salary_history'")[0].seq,100000);
  } finally {physicalCandidate.close();}
  const preservedBytes=fs.readFileSync(require('node:path').join(require('node:path').dirname(physicalResult.candidatePath),'original.sqlite'));
  assert.equal(require('node:crypto').createHash('sha256').update(preservedBytes).digest('hex'),sourceHash,'original SQLite must remain byte-identical');
  await assert.rejects(prepareMoneyCandidate(original,{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:sourceBytes,sourceDatabaseHash:'wrong'}),/哈希不一致/);
  const stale=new f.SQL.Database(new Uint8Array(sourceBytes));stale.run('UPDATE goods SET stock=stock+1');
  const staleBytes=Buffer.from(stale.export());stale.close();
  await assert.rejects(prepareMoneyCandidate(original,{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:staleBytes,
    sourceDatabaseHash:require('node:crypto').createHash('sha256').update(staleBytes).digest('hex')}),/同一账本状态/);
  const changedAi=new f.SQL.Database(new Uint8Array(sourceBytes));
  changedAi.run("INSERT INTO ai_conversation(id,title,pinned,created_by,created_at,updated_at,expires_at) VALUES('candidate-extra','Extra conversation',0,'admin','2026-01-01','2026-01-01','2099-01-01')");
  const changedAiBytes=Buffer.from(changedAi.export());changedAi.close();
  await assert.rejects(prepareMoneyCandidate(original,{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:changedAiBytes,
    sourceDatabaseHash:require('node:crypto').createHash('sha256').update(changedAiBytes).digest('hex')}),/AI 数据不一致/);
  await assert.rejects(prepareMoneyCandidate({...original,exportedAt:'2100-01-01T00:00:00.000Z'},{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:changedAiBytes,
    sourceDatabaseHash:require('node:crypto').createHash('sha256').update(changedAiBytes).digest('hex')}),/AI 数据不一致/,'outer timestamp cannot hide live AI rows');
  const expiring=new f.SQL.Database(new Uint8Array(changedAiBytes));
  const aiAsOf='2020-01-01T00:00:00.000Z';
  expiring.run("UPDATE ai_conversation SET expires_at='2020-01-01T00:00:01.000Z'");
  const aiAtExport=require('../src/store/ai-snapshot').readAiSnapshot(expiring,f.rows,aiAsOf);
  const archived=require('../src/store/business-backup').captureSnapshot(expiring,f.rows,require('../src/store/table-inventory.json'),original.snapshot.data,aiAtExport,{aiAsOf});
  const expiringBytes=Buffer.from(expiring.export());expiring.close();
  const expiryResult=await prepareMoneyCandidate(archived,{confirmSingleCurrencyLegacy:true,sourceDatabaseBytes:expiringBytes,
    sourceDatabaseHash:require('node:crypto').createHash('sha256').update(expiringBytes).digest('hex')});
  assert.equal(expiryResult.state,'candidate-review','expiry after the captured read time must not reject identical physical data');
  console.log('MONEY_V2_CANDIDATE_PASS',result.candidatePath);
})().catch(error=>{console.error(error.code,error.stack,error.details || '');process.exitCode=1;});
