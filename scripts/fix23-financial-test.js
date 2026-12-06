const fs = require('fs');
const path = require('path');
const Module = require('module');
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const snapshot = path.resolve(__dirname, '..');
const os = require('os');
const selected = process.argv.find(value => value.startsWith('--case='))?.slice(7);
if (!selected) {
  const cases = ['monthly-delete','monthly-lifecycle','history-monthly','history-monthly-cross','history-monthly-closed','monthly-instant-lifecycle','monthly-cross-lifecycle','history-recovery','history-recovery-spent','history-recovery-multiple','history-return','history-return-monthly','history-sales','payable-stale','payable-recovery','sales-instant-return','deleted-order-return','return-source-immutable','mode-controls','finance-atomicity-controls'];
  for (const name of cases) {
    const child = spawnSync(process.execPath, [__filename, '--case='+name, ...process.argv.slice(2)], {cwd:snapshot,env:process.env,stdio:'inherit',windowsHide:true});
    if (child.status !== 0) process.exit(child.status || 1);
  }
  console.log('FIX23_FINANCIAL_TEST_PASS'); process.exit(0);
}
assert(/^[a-z-]+$/.test(selected), 'Pass one explicit case');
const native = process.argv.includes('--engine=native');
if (native && !process.versions.electron) {
  const executable = require(path.join(snapshot, 'vendor/test-runner/node_modules/electron'));
  const child = spawnSync(executable, [__filename, ...process.argv.slice(2)], {
    cwd: snapshot, env: {...process.env, ELECTRON_RUN_AS_NODE: '1'}, stdio: 'inherit', windowsHide: true
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}
const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix23-financial-'));
let fixedNow = '2026-05-15T12:00:00.000Z';
const RealDate = Date;
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [fixedNow])); }
  static now() { return new RealDate(fixedNow).getTime(); }
};
const dataRoot = fs.mkdtempSync(path.join(probeRoot, `data-${selected}-${native ? 'native' : 'sqljs'}-`));
for (const name of ['appdata', 'localappdata', 'temp']) fs.mkdirSync(path.join(dataRoot, name));
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? '0' : '1';
process.env.APPDATA = path.join(dataRoot, 'appdata');
process.env.LOCALAPPDATA = path.join(dataRoot, 'localappdata');
process.env.TEMP = process.env.TMP = path.join(dataRoot, 'temp');
delete process.env.NODE_V8_COVERAGE;
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return {app: {getPath: () => dataRoot}};
  return originalLoad.call(this, request, parent, isMain);
};
const store = require(path.join(snapshot, 'src/store'));
const calc = require(path.join(snapshot, 'src/shared/customer-commission'));
let SQL, NativeDb, customer, goods;
const result = {case: selected, engine: native ? 'native' : 'sqljs', dataRoot, trace: []};
function read(sql, params = []) {
  if (native) {
    const db = new NativeDb(store.getSqliteStorePath(), {readonly: true});
    try { return db.prepare(sql).all(...params); } finally { db.close(); }
  }
  const db = new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
  try {
    const st = db.prepare(sql); st.bind(params);
    const rows = []; while (st.step()) rows.push(st.getAsObject()); st.free(); return rows;
  } finally { db.close(); }
}
function write(sql, params = []) {
  const db=native?new NativeDb(store.getSqliteStorePath()):new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
  try { if(native) db.prepare(sql).run(...params);else {db.run(sql,params);fs.writeFileSync(store.getSqliteStorePath(),db.export());} }finally{db.close();}
}
function businessFingerprint() {
  const tables=['sales_order','order_payment','return_order','return_order_item','goods','customer','customer_commission_ledger','customer_commission_account','business_no_counter','audit_log','finance_transaction'];
  return Object.fromEntries(tables.map(table=>[table,read('SELECT * FROM '+table+' ORDER BY rowid')]));
}
async function repair(kind) {
  const issues=await store.queryDatabaseList({module:'historicalRepairIssues',historyRepairAuthorized:true,page:1,pageSize:50});
  const issue=issues.rows.find(row=>row.kind===kind);assert(issue,JSON.stringify(issues));
  const before=businessFingerprint();
  let preview=await store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{issueKey:issue.issueKey,historyRepairAuthorized:true,actor:'financial_audit'});
  assert.deepEqual(businessFingerprint(),before,'preview has no persistent business effects');assert(preview.canApply,preview.reason);
  const apply=()=>store.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...preview,historyRepairAuthorized:true,confirmAmounts:true,actor:'financial_audit'});
  if(kind==='monthly-lifecycle') {
    write("CREATE TRIGGER fix23_fail_adjustment BEFORE INSERT ON customer_commission_adjustment BEGIN SELECT RAISE(ABORT,'FIX23_SIMULATED_FAILURE'); END");
    const fingerprint=businessFingerprint();await assert.rejects(apply,/FIX23_SIMULATED_FAILURE/);assert.deepEqual(businessFingerprint(),fingerprint,'failed history correction rolls back all business effects');
    write('DROP TRIGGER fix23_fail_adjustment');
  }
  const result=await apply();
  if(preview.proposal.money){assert(fs.existsSync(result.backupPath));}
  const after=businessFingerprint();assert.equal((await apply()).alreadyApplied,true);assert.deepEqual(businessFingerprint(),after,'repeat confirm has no effects');
  assert(!(await store.queryDatabaseList({module:'historicalRepairIssues',historyRepairAuthorized:true,page:1,pageSize:50})).rows.some(row=>row.issueKey===issue.issueKey),'resolved finding does not recur');
  return result;
}
const log = (step, detail) => { const row = {step, at: fixedNow, ...detail}; result.trace.push(row); console.log(JSON.stringify(row)); };
function at(value) { fixedNow = `${value}T12:00:00.000Z`; }
async function assign(rule, effectiveFrom = '2026-06-01') {
  const draft = await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save', {
    name: `Audit ${selected}`, type: 'product_rate', currencyCode: 'NGN', businessTimeZone: 'Africa/Lagos',
    basis: 'actual_payment', tierAlgorithm: 'volume', fulfillmentType: 'monthly', tiers: [],
    components: [], actorUsername: 'financial_audit', ...rule
  });
  for (const action of ['desktop-commission-rule-activate', 'desktop-commission-assignment-save']) {
    await store.mutateCustomerCommissionInDatabase(action, {versionId: draft.versionId, scopeType: 'customer',
      customerId: customer.id, effectiveFrom, reason: 'Disposable financial audit fixture', actorUsername: 'financial_audit'});
  }
  return draft;
}
async function order(quantity = 1) {
  return (await store.mutateDesktopOrderCreateInDatabase({customer: customer.name, salesRep: customer.salesRep,
    date: fixedNow.slice(0, 10) + ' 10:00:00', items: [{goodsId: goods.id, quantity}], actor: 'financial_audit'})).order;
}
async function collect(row, amount, extra = {}) {
  return store.mutateOrderPaymentInDatabase({orderNo: row.orderNo, parts: {cashAmount: amount},
    collection: true, method: '现金', actor: 'financial_audit', actorUsername: 'financial_audit', ...extra});
}
function account() { return read('SELECT available_balance, recovery_balance FROM customer_commission_account WHERE customer_id=? AND currency_code=?', [customer.id, 'NGN'])[0]; }
function ledger() { return read('SELECT id,period,event_type,order_no,base_amount,earned_amount,deduction_amount,wallet_amount,deferred_amount,offline_amount,recovery_delta,balance_delta FROM customer_commission_ledger WHERE customer_id=? ORDER BY id', [customer.id]); }
async function generateAndSettle(period, type = 'wallet_credited') {
  await store.mutateCustomerCommissionInDatabase('desktop-commission-period-generate', {period, actorUsername: 'financial_audit'});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-period-review', {period, reason: 'Disposable financial audit review', actorUsername: 'financial_audit'});
  const payable = read('SELECT id,period,gross_earned,net_payable,recovery_amount,status FROM customer_commission_payable WHERE customer_id=? AND period=?', [customer.id, period])[0];
  const visible=(await store.queryDatabaseList({module:'commissionPayables',filters:{period},page:1,pageSize:50})).rows.find(row=>row.id===payable.id);
  assert.equal(visible.recoveryOffset,Math.min(Math.max(0,visible.grossDeferred),Math.max(0,visible.recoveryAmount)));
  assert.equal(visible.remainingRecovery,Math.max(0,visible.recoveryAmount-visible.recoveryOffset));
  const settled = await store.mutateCustomerCommissionInDatabase('desktop-commission-payable-settle', {
    payableId: payable.id, settlementType: type, paymentChannel: 'external', externalPaymentReference: 'audit-only',
    reason: 'Disposable financial audit settlement', actorUsername: 'financial_audit'
  });
  log(`settle ${period}`, {payable, settledAmount: settled.amount, account: account()});
  return payable;
}
async function saveReturn(row, quantity) {
  return store.mutateActionInDatabase('desktop-return-save', {customer: customer.name, salesRep: customer.salesRep,
    sourceOrderNo: row.orderNo, items: [{goodsId: goods.id, sourceOrderLineId: row.items[0].lineId, quantity,
      unitPrice: row.items[0].unitPrice}], actor: 'financial_audit'});
}
(async () => {
  if (native) NativeDb = require(path.join(snapshot, 'vendor/native-sqlite/node_modules/better-sqlite3'));
  else {
    const sqlRoot = path.join(snapshot, 'vendor/sqljs/node_modules/sql.js/dist');
    SQL = await require(path.join(sqlRoot, 'sql-wasm.js'))({locateFile: file => path.join(sqlRoot, file)});
  }
  const seed = await store.loadState();
  assert.equal(path.resolve(store.getSqliteStorePath()).startsWith(path.resolve(dataRoot) + path.sep), true);
  if (native) assert.equal(store.databaseEngineStatus().active, 'native');
  seed.goods[0] = {...seed.goods[0], stock: 1000, originalPrice: 100000, price: 100000, discount: 1, customerCommissionRate: 0.05};
  await store.saveState(seed);
  goods = seed.goods[0];
  await store.mutateActionInDatabase('desktop-customer-save', {name: 'Financial Audit Customer', salesRep: seed.salesReps[0].name, actor: 'financial_audit'});
  customer = (await store.loadState()).customers.find(row => row.name === 'Financial Audit Customer');
  if (selected === 'return-source-immutable') {
    await assign({type:'product_rate',fulfillmentType:'wallet'}); at('2026-06-15');
    const a=await order(10); await collect(a,1000000);
    const returned=await saveReturn(a,1);
    const edit={customer:customer.name,salesRep:customer.salesRep,id:returned.row.id,returnNo:returned.returnNo,
      items:[{goodsId:goods.id,sourceOrderLineId:a.items[0].lineId,quantity:2,unitPrice:a.items[0].unitPrice}],actor:'financial_audit'};
    const before=businessFingerprint();
    for (const sourceOrderNo of ['', null, undefined, 'ANOTHER-ORDER']) {
      await assert.rejects(store.mutateActionInDatabase('desktop-return-save',{...edit,sourceOrderNo}),
        error=>error.code==='RETURN_SOURCE_IMMUTABLE');
      assert.deepEqual(businessFingerprint(),before,'Changing or omitting the source must have no business writes');
    }
    await store.mutateActionInDatabase('desktop-return-save',{...edit,sourceOrderNo:a.orderNo});
    assert.equal(account().available_balance,40000);
    assert.equal(ledger().reduce((sum,row)=>sum+row.balance_delta,0),40000);
    await saveReturn(a,1);
    assert.equal(account().available_balance,35000);
    assert.equal(ledger().reduce((sum,row)=>sum+row.balance_delta,0),35000);
    log('return source preserved',{account:account(),ledger:ledger()});
  } else if(['history-monthly-cross','monthly-cross-lifecycle'].includes(selected)) {
    await assign({type:'monthly_tier',tiers:[{minAmount:0,maxAmount:1000000,ratePercent:3},{minAmount:1000000,maxAmount:null,ratePercent:5}]});at('2026-06-15');
    const a=await order(6),b=await order(8);await collect(a,300000);await collect(b,800000);at('2026-07-15');await collect(a,300000);
    await store.mutateDesktopOrderDeleteInDatabase({orderNo:a.orderNo,reason:'cross month',actor:'financial_audit'});
    if(selected==='history-monthly-cross') {
      const deletions=ledger().filter(row=>row.event_type==='deletion');
      write('DELETE FROM customer_commission_ledger WHERE id=?',[deletions[1].id]);
      write("UPDATE customer_commission_ledger SET period='2026-07',earned_amount=-18000,deferred_amount=-18000,base_amount=-600000,payload_json='{}' WHERE id=?",[deletions[0].id]);
      await repair('monthly-lifecycle');await repair('monthly-lifecycle');
      assert.equal(read("SELECT SUM(base_amount) amount FROM customer_commission_ledger WHERE period='2026-06'")[0].amount,800000);
      assert.equal(read("SELECT SUM(base_amount) amount FROM customer_commission_ledger WHERE period='2026-07'")[0].amount,0);
    }
    assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),24000);
    await store.mutateDesktopOrderRestoreInDatabase({orderNo:a.orderNo,reason:'restore original months',actor:'financial_audit'});
    assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),64000);
  } else if(selected==='history-monthly-closed') {
    await assign({type:'monthly_tier',tiers:[{minAmount:0,maxAmount:1000000,ratePercent:3},{minAmount:1000000,maxAmount:null,ratePercent:5}]});at('2026-06-15');
    const a=await order(6),b=await order(5);await collect(a,600000);await collect(b,500000);at('2026-07-02');
    await generateAndSettle('2026-06','offline_paid');await store.mutateCustomerCommissionInDatabase('desktop-commission-period-close',{period:'2026-06',reason:'fixture',actorUsername:'financial_audit'});
    await store.mutateDesktopOrderDeleteInDatabase({orderNo:a.orderNo,reason:'closed month deletion',actor:'financial_audit'});
    write("UPDATE customer_commission_ledger SET earned_amount=-18000,deferred_amount=-18000,recovery_delta=0,base_amount=-600000,payload_json='{}' WHERE order_id=? AND event_type='deletion'",[a.id]);
    write('UPDATE customer_commission_account SET recovery_balance=0 WHERE customer_id=?',[customer.id]);
    await repair('monthly-lifecycle');assert.equal(account().recovery_balance,40000);
    assert.equal(read("SELECT SUM(deferred_amount) amount FROM customer_commission_ledger WHERE period='2026-07'")[0].amount,0);
    const c=await order(10),paid=await collect(c,1000000);assert.equal(paid.paymentRecord.commissionRecoveryApplied,40000);assert.equal(paid.paymentRecord.commissionDeferred,10000);
  } else if(selected==='monthly-instant-lifecycle') {
    await assign({type:'monthly_tier',fulfillmentType:'instant_deduction',tiers:[{minAmount:0,maxAmount:1000000,ratePercent:3},{minAmount:1000000,maxAmount:null,ratePercent:5}]});at('2026-06-15');
    const a=await order(6),b=await order(5);await collect(a,582000);await collect(b,463000);
    assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),55000);
    await store.mutateDesktopOrderDeleteInDatabase({orderNo:a.orderNo,reason:'instant tier deletion',actor:'financial_audit'});
    assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),15000);assert.equal(account().recovery_balance,22000);
    await store.mutateDesktopOrderRestoreInDatabase({orderNo:a.orderNo,reason:'restore instant',actor:'financial_audit'});
    assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),55000);assert.equal(account().recovery_balance,0);
  } else if(selected==='history-monthly') {
    await assign({type:'monthly_tier',tiers:[{minAmount:0,maxAmount:1000000,ratePercent:3},{minAmount:1000000,maxAmount:null,ratePercent:5}]});at('2026-06-15');
    const a=await order(6),b=await order(5);await collect(a,600000);await collect(b,500000);
    await store.mutateDesktopOrderDeleteInDatabase({orderNo:a.orderNo,reason:'Fixture legacy deletion',actor:'financial_audit'});
    write("UPDATE customer_commission_ledger SET earned_amount=-18000,deferred_amount=-18000,payload_json='{}' WHERE order_id=? AND event_type='deletion'",[a.id]);
    assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),37000);
    const preview=await store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{issueKey:'monthly-lifecycle:'+ledger()[0].id,historyRepairAuthorized:true});
    await store.mutateActionInDatabase('desktop-customer-save',{id:customer.id,name:customer.name,salesRep:customer.salesRep,phone:'new evidence',actor:'financial_audit'});
    await assert.rejects(()=>store.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',{...preview,historyRepairAuthorized:true,confirmAmounts:true}),/变化|检查/);
    await repair('monthly-lifecycle');assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),15000);
    at('2026-07-02');assert.equal((await generateAndSettle('2026-06')).net_payable,15000);
  } else if(['history-recovery','history-recovery-spent'].includes(selected)) {
    await assign({type:'product_rate'});at('2026-06-15');const a=await order(10);await collect(a,1000000);
    at('2026-07-02');await generateAndSettle('2026-06','offline_paid');
    await store.mutateCustomerCommissionInDatabase('desktop-commission-period-close',{period:'2026-06',reason:'fixture close',actorUsername:'financial_audit'});
    const b=await order(10);await collect(b,1000000);await saveReturn(a,10);
    at('2026-08-02');const july=await generateAndSettle('2026-07');
    write("UPDATE customer_commission_ledger SET deferred_amount=0,recovery_delta=0,payload_json=json_remove(payload_json,'$.recoveryOffset') WHERE event_key=?",['customer-commission:settlement:'+july.id]);
    write('UPDATE customer_commission_account SET recovery_balance=50000 WHERE customer_id=?',[customer.id]);
    if(selected==='history-recovery-spent'){const c=await order(10);await collect(c,1000000);assert.equal(account().recovery_balance,0);}
    await repair('payable-recovery');assert.equal(account().recovery_balance,0);
    const c=await order(10),paid=await collect(c,1000000);assert.equal(paid.paymentRecord.commissionRecoveryApplied||0,0);
    assert.equal(paid.paymentRecord.commissionDeferred,50000);
    if(selected==='history-recovery-spent') {
      assert.equal(read("SELECT SUM(deferred_amount) AS amount FROM customer_commission_ledger WHERE period='2026-08' AND event_type<>'settlement'")[0].amount,100000);
      const stats=await store.queryDatabaseStats({module:'commissionStats',filters:{period:'2026-08',customer:customer.name},page:1,pageSize:20});
      assert.equal(stats.rows.find(row=>row.name===customer.name).deferredAmount,100000,'history offset is attributed to its original month');
    }
  } else if(selected==='history-recovery-multiple') {
    await assign({type:'product_rate'});at('2026-06-15');const a=await order(10);await collect(a,1000000);
    at('2026-07-02');await generateAndSettle('2026-06','offline_paid');const b=await order(10);await collect(b,1000000);
    at('2026-08-02');const c=await order(10);await collect(c,1000000);
    at('2026-09-02');await saveReturn(a,10);
    for(const period of ['2026-07','2026-08']) {
      const payable=await generateAndSettle(period);
      write("UPDATE customer_commission_ledger SET deferred_amount=0,recovery_delta=0,payload_json=json_remove(payload_json,'$.recoveryOffset') WHERE event_key=?",['customer-commission:settlement:'+payable.id]);
      write('UPDATE customer_commission_account SET recovery_balance=50000 WHERE customer_id=?',[customer.id]);
    }
    await repair('payable-recovery');assert.equal(account().recovery_balance,0);assert.equal(account().available_balance,50000);
    assert(!(await store.queryDatabaseList({module:'historicalRepairIssues',historyRepairAuthorized:true,page:1,pageSize:50})).rows.some(row=>row.kind==='payable-recovery'));
    const next=await order(10),paid=await collect(next,1000000);assert.equal(paid.paymentRecord.commissionRecoveryApplied||0,0);
  } else if(selected==='history-return-monthly') {
    await assign({type:'monthly_tier',tiers:[{minAmount:0,maxAmount:null,ratePercent:3}]});at('2026-06-15');
    const a=await order(),b=await order();await collect(a,100000);await collect(b,100000);const returned=await saveReturn(b,1);
    at('2026-06-16');await store.mutateDesktopOrderDeleteInDatabase({orderNo:a.orderNo,reason:'fixture deleted source',actor:'financial_audit'});
    const stored=read('SELECT * FROM return_order WHERE id=?',[returned.id||returned.row.id])[0],snapshot=JSON.parse(stored.payload_json);
    snapshot.sourceOrderNo=a.orderNo;snapshot.date='2026-06-17 12:00:00';snapshot.items[0].sourceOrderLineId=a.items[0].lineId;
    write('UPDATE return_order SET source_order_no=?,return_date=?,created_at=?,payload_json=? WHERE id=?',[a.orderNo,snapshot.date,'2026-06-17T12:00:00Z',JSON.stringify(snapshot),stored.id]);
    write('UPDATE return_order_item SET source_order_line_id=? WHERE return_id=?',[a.items[0].lineId,stored.id]);
    const effect=read("SELECT * FROM customer_commission_ledger WHERE source_type='return_order' AND source_id=?",[stored.return_no])[0],nextId=read('SELECT MAX(id)+1 id FROM customer_commission_ledger')[0].id;
    write("UPDATE customer_commission_ledger SET id=?,order_id=?,order_no=?,occurred_at='2026-06-17T12:00:00Z' WHERE id=?",[nextId,a.id,a.orderNo,effect.id]);
    write('UPDATE commission_return_state SET order_id=?,order_line_id=? WHERE order_id=?',[a.id,a.items[0].lineId,b.id]);
    at('2026-06-18');await repair('inactive-return');
    assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),3000);assert.equal(read('SELECT stock FROM goods WHERE id=?',[goods.id])[0].stock,999);
    assert.equal(read('SELECT COUNT(*) n FROM commission_return_state WHERE order_id=?',[a.id])[0].n,0);
    await store.mutateDesktopOrderRestoreInDatabase({orderNo:a.orderNo,reason:'restore after historical repair',actor:'financial_audit'});
    await saveReturn(a,1);assert.equal(ledger().reduce((sum,row)=>sum+row.earned_amount,0),3000);
  } else if(selected==='history-return') {
    await assign({type:'disabled'});at('2026-06-15');const a=await order();await collect(a,100000);await saveReturn(a,1);
    const row=read('SELECT payload_json FROM sales_order WHERE id=?',[a.id])[0];const snapshot=JSON.parse(row.payload_json);snapshot.deletedAt='2026-06-14T10:00:00.000Z';snapshot.status='已删除';
    write("UPDATE sales_order SET deleted_at=?,financial_effective=0,status='已删除',payload_json=? WHERE id=?",[snapshot.deletedAt,JSON.stringify(snapshot),a.id]);
    const beforeStock=read('SELECT stock FROM goods WHERE id=?',[goods.id])[0].stock;
    await repair('inactive-return');assert.equal(read('SELECT COUNT(*) n FROM return_order')[0].n,0);assert.equal(read('SELECT stock FROM goods WHERE id=?',[goods.id])[0].stock,beforeStock-1);assert.equal(read('SELECT return_balance FROM customer WHERE id=?',[customer.id])[0].return_balance,0);
  } else if(selected==='history-sales') {
    at('2026-06-15');const a=await order(2);await collect(a,200000);const r=await saveReturn(a,2);
    write("UPDATE return_order SET sales_commission_rate=0.1,deduction_amount=190000,payload_json=json_remove(json_set(payload_json,'$.deductionAmount',190000),'$.salesCommissionAlgorithmVersion') WHERE id=?",[r.id||r.row.id]);
    const before=read('SELECT deduction_amount,payload_json FROM return_order');await repair('sales-return-base');assert.deepEqual(read('SELECT deduction_amount,payload_json FROM return_order'),before);
  } else if(selected==='payable-stale') {
    await assign({type:'product_rate'});at('2026-06-15');const a=await order(10);await collect(a,1000000);at('2026-07-02');
    await store.mutateCustomerCommissionInDatabase('desktop-commission-period-generate',{period:'2026-06',actorUsername:'financial_audit'});
    await store.mutateDesktopOrderDeleteInDatabase({orderNo:a.orderNo,reason:'changed after preview',actor:'financial_audit'});
    await assert.rejects(()=>store.mutateCustomerCommissionInDatabase('desktop-commission-period-review',{period:'2026-06',reason:'test',actorUsername:'financial_audit'}),error=>error.code==='COMMISSION_PAYABLE_STALE');
  } else if (['monthly-delete','monthly-lifecycle'].includes(selected)) {
    await assign({type: 'monthly_tier', tiers: [{minAmount: 0, maxAmount: 1000000, ratePercent: 3}, {minAmount: 1000000, maxAmount: null, ratePercent: 5}]});
    at('2026-06-15');
    const a = await order(6), b = await order(5);
    const pa = await collect(a, 600000), pb = await collect(b, 500000);
    log('collect A then B', {A: a.orderNo, B: b.orderNo, commissionA: pa.paymentRecord.commissionEarned, commissionB: pb.paymentRecord.commissionEarned, ledger: ledger()});
    const blocked = await store.queryOrderDeleteBlockReason({orderNo: a.orderNo});
    log('delete preflight', {blocked});
    await store.mutateDesktopOrderDeleteInDatabase({orderNo: a.orderNo, reason: 'Cancel A', actor: 'financial_audit'});
    const rows = ledger();
    const earned = rows.reduce((n, row) => n + row.earned_amount, 0);
    log('delete A', {ledger: rows, observedEarned: earned, expectedEarned: 15000, account: account(), stock: read('SELECT stock FROM goods WHERE id=?', [goods.id])[0]});
    assert.equal(earned, 15000, 'B01: deleting an earlier order must remove the monthly-tier upgrade too');
    assert.equal(rows.reduce((n,row)=>n+row.base_amount,0),500000);
    if (selected === 'monthly-lifecycle') {
      const c = await order(2); await collect(c,200000);
      assert.equal(ledger().reduce((n,row)=>n+row.earned_amount,0),21000);
      await store.mutateDesktopOrderRestoreInDatabase({orderNo:a.orderNo,reason:'Restore A after C',actor:'financial_audit'});
      assert.equal(ledger().reduce((n,row)=>n+row.earned_amount,0),65000);
      assert.equal(ledger().reduce((n,row)=>n+row.base_amount,0),1300000);
      await store.mutateDesktopOrderDeleteInDatabase({orderNo:a.orderNo,reason:'Cancel restored A',actor:'financial_audit'});
      assert.equal(ledger().reduce((n,row)=>n+row.earned_amount,0),21000);
      assert.equal(ledger().reduce((n,row)=>n+row.base_amount,0),700000);
    }
    at('2026-07-02');
    const payable = await generateAndSettle('2026-06');
    const expected = selected === 'monthly-lifecycle' ? 21000 : 15000;
    assert.equal(payable.net_payable, expected);
    result.finding = {observed: payable.net_payable, expected};
  } else if (selected === 'payable-recovery') {
    await assign({type: 'product_rate'});
    at('2026-06-15');
    const a = await order(10); await collect(a, 1000000);
    at('2026-07-02');
    await generateAndSettle('2026-06', 'offline_paid');
    await store.mutateCustomerCommissionInDatabase('desktop-commission-period-close', {period: '2026-06', reason: 'Audit close', actorUsername: 'financial_audit'});
    const b = await order(10); await collect(b, 1000000);
    log('July commission earned before return', {account: account(), ledger: ledger()});
    at('2026-07-10');
    const returned = await saveReturn(a, 10);
    log('return settled June order', {reversal: returned.commissionReturn, account: account(), ledger: ledger()});
    assert.equal(account().recovery_balance, 50000);
    at('2026-08-02');
    const july = await generateAndSettle('2026-07');
    assert.equal(july.net_payable, 0);
    log('after July payable absorbed debt', {observedRecovery: account().recovery_balance, expectedRecovery: 0, ledger: ledger()});
    assert.equal(account().recovery_balance, 0, 'B02: settlement must consume the recovery it offsets');
    const c = await order(10); const pc = await collect(c, 1000000);
    log('next earning keeps the settled recovery cleared', {earned: pc.paymentRecord.commissionEarned, recoveryApplied: pc.paymentRecord.commissionRecoveryApplied, deferred: pc.paymentRecord.commissionDeferred, expectedDeferred: 50000, account: account(), ledger: ledger()});
    assert.equal(pc.paymentRecord.commissionRecoveryApplied || 0, 0);
    assert.equal(pc.paymentRecord.commissionDeferred, 50000);
    result.finding = {recoveryChargedTwice: pc.paymentRecord.commissionRecoveryApplied || 0, observedNextDeferred: pc.paymentRecord.commissionDeferred};
  } else if (selected === 'sales-instant-return') {
    await store.mutateActionInDatabase('desktop-sales-rep-save', {name: 'Audit Sales Rep', commissionRate: 0.1, baseSalary: 0, actor: 'financial_audit'});
    await store.mutateActionInDatabase('desktop-customer-save', {id: customer.id, name: customer.name, salesRep: 'Audit Sales Rep', actor: 'financial_audit'});
    customer = (await store.loadState()).customers.find(row => row.id === customer.id);
    await assign({type: 'order_tier', basis: 'full_order_first_positive_payment', fulfillmentType: 'instant_deduction',
      tiers: [{minAmount: 0, maxAmount: 1000000, ratePercent: 3}, {minAmount: 1000000, maxAmount: null, ratePercent: 5}]});
    at('2026-06-15');
    const a = await order(10);
    const paid = await collect(a, 950000);
    log('fully settle using instant customer commission', {order: a.orderNo, cash: paid.paymentRecord.cashAmount, instantDeduction: paid.paymentRecord.commissionAutoDeduction,
      paid: paid.order.paidAmount, arrears: paid.order.arrearsAmount, salesRate: paid.paymentRecord.salesCommissionRate});
    assert.equal(paid.order.arrearsAmount, 0);
    const beforeReturn = await store.queryDatabaseStats({module: 'salesRepStats', filters: {period: '2026-06', salesRep: 'Audit Sales Rep'}, page: 1, pageSize: 20});
    const returned = await saveReturn(a, 10);
    const afterReturn = await store.queryDatabaseStats({module: 'salesRepStats', filters: {period: '2026-06', salesRep: 'Audit Sales Rep'}, page: 1, pageSize: 20});
    const amounts = rows => rows.map(({name, receivedPlusCommission, paidAmount, commissionBalance, returnsAmount, performanceAmount, commissionAmount, totalSalary}) =>
      ({name, receivedPlusCommission, paidAmount, commissionBalance, returnsAmount, performanceAmount, commissionAmount, totalSalary}));
    log('return every sold item', {grossReturn: returned.row.grossReturnAmount, customerRefundCredit: returned.row.deductionAmount, customerCommissionClawback: returned.row.commissionReversal,
      beforeReturn: amounts(beforeReturn.rows), afterReturn: amounts(afterReturn.rows), expectedSalesCommission: 0});
    const rep = afterReturn.rows.find(row => row.name === 'Audit Sales Rep');
    assert.equal(rep.commissionAmount, 0, 'B05: returning all goods must reverse the complete original sales commission');
    assert.equal(rep.performanceAmount, 0);
    result.finding = {observedSalesCommission: rep.commissionAmount, expectedSalesCommission: 0, grossSale: 1000000, cashCollected: 950000, refundCredit: 950000};
  } else if (selected === 'deleted-order-return') {
    await assign({type: 'disabled'});
    at('2026-06-15');
    const a = await order(1);
    await collect(a, 100000);
    log('sale', {order: a.orderNo, stock: read('SELECT stock FROM goods WHERE id=?', [goods.id])[0]});
    await store.mutateDesktopOrderDeleteInDatabase({orderNo: a.orderNo, reason: 'Audit cancelled order', actor: 'financial_audit'});
    log('order deleted and stock restored', {stock: read('SELECT stock FROM goods WHERE id=?', [goods.id])[0],
      order: read('SELECT order_no,status,deleted_at FROM sales_order WHERE id=?', [a.id])[0]});
    let previewError;
    try {
      await store.queryDatabaseList({module: 'commissionReturnPreview', sourceOrderNo: a.orderNo,
        items: [{goodsId: goods.id, sourceOrderLineId: a.items[0].lineId, quantity: 1}]});
    } catch(error) { previewError = {message: error.message, status: error.status}; }
    const returned = {}; await assert.rejects(saveReturn(a, 1), error => error.code === 'RETURN_SOURCE_INACTIVE', 'B03: the final transaction must reject deleted source orders');
    const stock = read('SELECT stock FROM goods WHERE id=?', [goods.id])[0].stock;
    const credit = read('SELECT return_balance FROM customer WHERE id=?', [customer.id])[0].return_balance;
    log('final transaction rejects return on deleted order', {previewError, returnNo: returned.returnNo, stock, expectedStock: 1000, refundCredit: credit, expectedRefundCredit: 0,
      inventoryHistory: read('SELECT source_type,source_no,change_qty FROM stock_history WHERE goods_id=? ORDER BY id', [goods.id])});
    assert.equal(stock, 1000);
    assert.equal(credit, 0);
    result.finding = {extraStock: stock - 1000, inventedRefundCredit: credit, previewAndMutationRejected: !!previewError};
  } else if (selected === 'mode-controls') {
    const monthlyTiers = [{minAmount: 0, maxAmount: 10000000, ratePercent: 3}, {minAmount: 10000000, maxAmount: 50000000, ratePercent: 5}, {minAmount: 50000000, maxAmount: null, ratePercent: 8}];
    const definitions = [
      {mode: 'disabled', rule: {type: 'disabled'}, cash: 1000000, earned: 0, deferred: 0, wallet: 0, deduction: 0},
      {mode: 'product_monthly', rule: {type: 'product_rate'}, cash: 1000000, earned: 50000, deferred: 50000, wallet: 0, deduction: 0},
      {mode: 'monthly_tier', rule: {type: 'monthly_tier', tiers: monthlyTiers}, cash: 1000000, earned: 30000, deferred: 30000, wallet: 0, deduction: 0},
      {mode: 'order_tier_instant', rule: {type: 'order_tier', basis: 'full_order_first_positive_payment', fulfillmentType: 'instant_deduction',
        tiers: [{minAmount: 0, maxAmount: 1000000, ratePercent: 3}, {minAmount: 1000000, maxAmount: null, ratePercent: 5}]}, cash: 950000, earned: 50000, deferred: 0, wallet: 0, deduction: 50000},
      {mode: 'monthly_tier_instant', rule: {type: 'monthly_tier', fulfillmentType: 'instant_deduction', tiers: monthlyTiers}, cash: 970000, earned: 30000, deferred: 0, wallet: 0, deduction: 30000},
      {mode: 'advanced', rule: {type: 'custom', fulfillmentType: 'wallet', components: [{type: 'percentage', ratePercent: 2}, {type: 'per_order', amount: 1000},
        {type: 'per_unit', amount: 100}, {type: 'bonus', threshold: 1000000, amount: 5000}, {type: 'minimum', amount: 25000}, {type: 'cap', amount: 26000}]},
        cash: 1000000, earned: 26000, deferred: 0, wallet: 26000, deduction: 0}
    ];
    const repName = customer.salesRep;
    for (const d of definitions) {
      const name = `Audit control ${d.mode}`;
      await store.mutateActionInDatabase('desktop-customer-save', {name, salesRep: repName, actor: 'financial_audit'});
      customer = (await store.loadState()).customers.find(row => row.name === name);
      await assign(d.rule);
      d.customer = customer;
    }
    at('2026-06-15');
    for (const d of definitions) {
      customer = d.customer;
      const a = await order(10);
      const zero = await collect(a, 0, {allowZero: true});
      assert.equal(zero.paymentRecord.commissionEarned, 0);
      assert.equal(read('SELECT financial_effective FROM sales_order WHERE id=?', [a.id])[0].financial_effective, 1);
      const positive = await collect(a, d.cash);
      const payment = positive.paymentRecord;
      assert.deepEqual([payment.commissionEarned, payment.commissionDeferred, payment.commissionWalletCredit, Number(payment.commissionAutoDeduction || 0)],
        [d.earned, d.deferred, d.wallet, d.deduction]);
      assert.equal(positive.order.arrearsAmount, 0);
      for (const field of ['commissionEarned', 'commissionDeferred', 'commissionWalletCredit', 'commissionDeduction']) {
        assert.equal(payment.allocations.reduce((sum, a) => sum + a[field], 0), payment[field]);
      }
      await saveReturn(a, 10);
      assert.equal(ledger().reduce((sum, row) => sum + row.earned_amount, 0), 0);
      assert.equal(account().available_balance, 0);
      assert.equal(account().recovery_balance, 0);
      log('commission mode control passed', {mode: d.mode, cash: d.cash, earned: d.earned, zeroFinancialEffective: true, fullReturnNetCustomerCommission: 0});
    }
    assert.equal(read('SELECT stock FROM goods WHERE id=?', [goods.id])[0].stock, 1000);
    result.control = 'six-mode zero collection, positive collection, allocation conservation and full return';
  } else if (selected === 'finance-atomicity-controls') {
    at('2026-06-15');
    const actor = {actor: 'financial_audit', actorUsername: 'financial_audit'};
    const a = (await store.mutateFinanceInDatabase('desktop-finance-account-save', {...actor, name: 'Audit Cash', accountType: 'cash', currency: 'NGN', openingDate: '2026-06-01', openingBalance: 100000})).account;
    const b = (await store.mutateFinanceInDatabase('desktop-finance-account-save', {...actor, name: 'Audit Bank', accountType: 'bank', bankName: 'Audit Bank', accountNumber: '00001111', currency: 'NGN', openingDate: '2026-06-01', openingBalance: 0})).account;
    const before = {transactions: read('SELECT * FROM finance_transaction'), audits: read('SELECT COUNT(*) n FROM audit_log')[0].n};
    await assert.rejects(() => store.mutateFinanceInDatabase('desktop-finance-transfer-post', {...actor, fromAccountId: a.id, toAccountId: b.id, amount: 100000,
      feeAccountId: a.id, feeAmount: 100, occurredAt: '2026-06-15 12:00:00', note: 'Audit transfer failure'}), error => error.code === 'FINANCE_INSUFFICIENT_BALANCE');
    assert.deepEqual(read('SELECT * FROM finance_transaction'), before.transactions);
    assert.equal(read('SELECT COUNT(*) n FROM audit_log')[0].n, before.audits);
    await store.mutateFinanceInDatabase('desktop-finance-transfer-post', {...actor, fromAccountId: a.id, toAccountId: b.id, amount: 50000,
      feeAccountId: a.id, feeAmount: 100, occurredAt: '2026-06-15 12:00:00', note: 'Audit transfer'});
    log('transfer atomicity control passed', {failedTransferLeftNoRows: true, committedTransactionCount: read('SELECT COUNT(*) n FROM finance_transaction')[0].n});
    at('2026-07-02');
    const closed = await store.mutateFinanceInDatabase('desktop-finance-period-close-month', {...actor, financePeriodCloseAuthorized: true, periodKey: '2026-06',
      accounts: [{accountId: a.id, actualBalance: 49900}, {accountId: b.id, actualBalance: 50000}]});
    assert.equal(closed.period.version, 1);
    const category = read("SELECT id FROM finance_category WHERE direction='income' LIMIT 1")[0];
    await assert.rejects(() => store.mutateFinanceInDatabase('desktop-finance-transaction-post', {...actor, accountId: a.id, amount: 100,
      transactionType: 'income', categoryId: category.id, occurredAt: '2026-06-29 12:00:00', note: 'Audit closed month'}), /已经月结/);
    await store.mutateFinanceInDatabase('desktop-finance-period-reopen-month', {...actor, financePeriodCloseAuthorized: true, periodKey: '2026-06', reason: 'Audit reopen'});
    const reclosed = await store.mutateFinanceInDatabase('desktop-finance-period-close-month', {...actor, financePeriodCloseAuthorized: true, periodKey: '2026-06',
      accounts: [{accountId: a.id, actualBalance: 49900}, {accountId: b.id, actualBalance: 50000}]});
    assert.equal(reclosed.period.version, 2);
    const preview1 = await store.previewBusinessNo({prefix: 'SO', date: '2026-07-02'});
    const preview2 = await store.previewBusinessNo({prefix: 'SO', date: '2026-07-02'});
    assert.deepEqual(preview2, preview1);
    const source = await order(1);
    await store.mutateDesktopOrderDeleteInDatabase({...actor, orderNo: source.orderNo, reason: 'Audit numbering'});
    const next = await order(1);
    assert.notEqual(next.orderNo, source.orderNo);
    log('period and numbering controls passed', {version: reclosed.period.version, previewDoesNotReserve: true, deletedNumberNotReused: true});
    result.control = 'transfer+fee rollback, month close/reopen version, closed-month rejection, preview and numbering';
  } else {
    throw new Error('Unknown case: ' + selected);
  }
  result.foreignKeyCheck = read('PRAGMA foreign_key_check');
  result.engineStatus = store.databaseEngineStatus();
  result.status = 'passed';
  const output = path.join(probeRoot, `${selected}-${native ? 'native' : 'sqljs'}-result.json`);
  fs.writeFileSync(output, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({status: result.status, finding: result.finding, output, dataRoot, foreignKeyCheck: result.foreignKeyCheck}));
})().catch(error => {
  result.status = 'probe-error'; result.error = {message: error.message, code: error.code, stack: error.stack};
  fs.writeFileSync(path.join(probeRoot, `${selected}-${native ? 'native' : 'sqljs'}-result.json`), JSON.stringify(result, null, 2));
  console.error(error); process.exitCode = 1;
});

process.once("exit", () => { try { fs.rmSync(probeRoot, {recursive:true,force:true}); } catch (_) {} });
