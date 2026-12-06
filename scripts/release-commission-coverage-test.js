const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');

const repo = path.resolve(__dirname, '..');
const cases = ['settled-adjustment', 'review-coverage', 'close-coverage', 'legacy-settled-gap',
  'recovery', 'history-recovery', 'history-open', 'monthly-lifecycle'];
const selected = process.argv.find(value => value.startsWith('--case='))?.slice(7);
const engine = process.argv.find(value => value.startsWith('--engine='))?.slice(9);
if (selected) assert(cases.includes(selected), 'Unknown coverage case');
if (engine) assert(['sqljs', 'native'].includes(engine), 'Unknown SQLite engine');
if (!selected || !engine) {
  for (const backend of engine ? [engine] : ['sqljs', 'native']) {
    for (const name of selected ? [selected] : cases) {
      const child = spawnSync(process.execPath, [__filename, '--case=' + name, '--engine=' + backend], {
        cwd: repo, env: process.env, stdio: 'inherit', windowsHide: true
      });
      if (child.error) throw child.error;
      if (child.status !== 0) process.exit(child.status || 1);
    }
  }
  console.log('RELEASE_COMMISSION_COVERAGE_TEST_PASS');
  process.exit(0);
}
const native = engine === 'native';
if (native && !process.versions.electron) {
  const executable = require(path.join(repo, 'vendor/test-runner/node_modules/electron'));
  const child = spawnSync(executable, [__filename, ...process.argv.slice(2)], {
    cwd: repo, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

// The store and Electron shim are loaded only after every writable path has
// been redirected. SQL writes below only construct legacy disposable fixtures.
const temporaryRoot = path.resolve(os.tmpdir());
const dataRoot = fs.mkdtempSync(path.join(temporaryRoot, 'business-manager-commission-coverage-'));
for (const name of ['appdata', 'localappdata', 'temp']) fs.mkdirSync(path.join(dataRoot, name));
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? '0' : '1';
process.env.APPDATA = path.join(dataRoot, 'appdata');
process.env.LOCALAPPDATA = path.join(dataRoot, 'localappdata');
process.env.TEMP = process.env.TMP = path.join(dataRoot, 'temp');
delete process.env.NODE_V8_COVERAGE;
let fixedNow = '2026-05-15T12:00:00.000Z';
const RealDate = Date;
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [fixedNow])); }
  static now() { return new RealDate(fixedNow).getTime(); }
};
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => dataRoot } };
  return originalLoad.call(this, request, parent, isMain);
};
const store = require('../src/store');
let SQL, NativeDb, customer, otherCustomer, goods;
const actor = { actor: 'commission_coverage', actorUsername: 'commission_coverage', reason: '隔离佣金覆盖回归' };
const tiers = [{ minAmount: 0, maxAmount: 1000000, ratePercent: 3 },
  { minAmount: 1000000, maxAmount: null, ratePercent: 5 }];
const at = date => { fixedNow = date + 'T12:00:00.000Z'; };
const mutate = (action, payload = {}) => store.mutateCustomerCommissionInDatabase(action, { ...actor, ...payload });
const generate = (period, extra = {}) => mutate('desktop-commission-period-generate', { period, ...extra });
const review = period => mutate('desktop-commission-period-review', { period });
const close = period => mutate('desktop-commission-period-close', { period });
const adjustment = (period, amount, currencyCode = 'NGN', customerId = customer.id) =>
  mutate('desktop-commission-adjustment-save', { period, amount, currencyCode, customerId });

function read(sql, params = []) {
  const db = native ? new NativeDb(store.getSqliteStorePath(), { readonly: true })
    : new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
  try {
    if (native) return db.prepare(sql).all(...params);
    const statement = db.prepare(sql);
    try {
      statement.bind(params);
      const result = [];
      while (statement.step()) result.push(statement.getAsObject());
      return result;
    } finally { statement.free(); }
  } finally { db.close(); }
}

function write(sql, params = []) {
  const db = native ? new NativeDb(store.getSqliteStorePath())
    : new SQL.Database(fs.readFileSync(store.getSqliteStorePath()));
  try {
    if (native) db.prepare(sql).run(...params);
    else { db.run(sql, params); fs.writeFileSync(store.getSqliteStorePath(), db.export()); }
  } finally { db.close(); }
}

function fingerprint() {
  const tables = ['customer', 'customer_commission_account', 'customer_commission_ledger',
    'customer_commission_period', 'customer_commission_payable', 'customer_commission_payable_item',
    'customer_commission_adjustment', 'business_no_counter', 'audit_log', 'app_meta'];
  return Object.fromEntries(tables.map(table => [table, read('SELECT * FROM ' + table + ' ORDER BY rowid')]));
}

async function rejectsAtomically(action, payload, code) {
  const before = fingerprint();
  await assert.rejects(() => mutate(action, payload), error => error.code === code);
  assert.deepEqual(fingerprint(), before, 'Rejected action must preserve money, documents, counters, audit and revision');
}

function account(currencyCode = 'NGN', customerId = customer.id) {
  return read('SELECT available_balance, recovery_balance FROM customer_commission_account WHERE customer_id=? AND currency_code=?',
    [customerId, currencyCode])[0];
}

async function settleAll(period, settlementType = 'wallet_credited') {
  const payables = read("SELECT * FROM customer_commission_payable WHERE period=? AND status='reviewed' ORDER BY id", [period]);
  for (const payable of payables) {
    await mutate('desktop-commission-payable-settle', { payableId: payable.id, settlementType,
      paymentChannel: 'external', externalPaymentReference: 'DISPOSABLE-COVERAGE' });
  }
  return payables;
}

async function generateAndSettle(period, settlementType) {
  await generate(period);
  await review(period);
  return settleAll(period, settlementType);
}

async function assign(type = 'monthly_tier') {
  const draft = await mutate('desktop-commission-rule-save', { name: '覆盖测试规则', type,
    currencyCode: 'NGN', businessTimeZone: 'Africa/Lagos', basis: 'actual_payment',
    tierAlgorithm: 'volume', fulfillmentType: 'monthly', tiers: type === 'monthly_tier' ? tiers : [], components: [] });
  for (const action of ['desktop-commission-rule-activate', 'desktop-commission-assignment-save']) {
    await mutate(action, { versionId: draft.versionId, scopeType: 'customer', customerId: customer.id,
      effectiveFrom: '2026-06-01' });
  }
}

async function order(quantity) {
  return (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: customer.name,
    salesRep: customer.salesRep, date: fixedNow.slice(0, 10) + ' 10:00:00', items: [{ goodsId: goods.id, quantity }] })).order;
}
const collect = (row, amount) => store.mutateOrderPaymentInDatabase({ ...actor, orderNo: row.orderNo,
  parts: { cashAmount: amount }, collection: true, method: '现金' });
const removeOrder = row => store.mutateDesktopOrderDeleteInDatabase({ ...actor, orderNo: row.orderNo });

async function repair(kind) {
  const issues = await store.queryDatabaseList({ module: 'historicalRepairIssues', historyRepairAuthorized: true, pageSize: 50 });
  const issue = issues.rows.find(row => row.kind === kind);
  assert(issue, 'Expected history issue: ' + kind);
  const payload = { ...actor, historyRepairAuthorized: true };
  const preview = await store.mutateHistoryRepairInDatabase('desktop-history-repair-preview', { ...payload, issueKey: issue.issueKey });
  assert(preview.canApply, preview.reason);
  const confirm = () => store.mutateHistoryRepairInDatabase('desktop-history-repair-confirm',
    { ...payload, ...preview, confirmAmounts: true });
  const result = await confirm();
  assert(fs.existsSync(result.backupPath), 'Real history confirmation must create a backup');
  assert(path.resolve(result.backupPath).startsWith(path.resolve(dataRoot) + path.sep));
  const after = fingerprint();
  assert.equal((await confirm()).alreadyApplied, true);
  assert.deepEqual(fingerprint(), after, 'History confirmation retry must not duplicate effects');
}

async function run() {
  if (native) NativeDb = require('../vendor/native-sqlite/node_modules/better-sqlite3');
  else {
    const sqlRoot = path.join(repo, 'vendor/sqljs/node_modules/sql.js/dist');
    SQL = await require(path.join(sqlRoot, 'sql-wasm.js'))({ locateFile: file => path.join(sqlRoot, file) });
  }
  const seed = await store.loadState();
  assert(path.resolve(store.getSqliteStorePath()).startsWith(path.resolve(dataRoot) + path.sep));
  assert.equal(store.databaseEngineStatus().active, engine, 'No SQLite backend fallback is allowed');
  seed.goods[0] = { ...seed.goods[0], stock: 1000, originalPrice: 100000, price: 100000, discount: 1, customerCommissionRate: 0.05 };
  await store.saveState(seed);
  goods = seed.goods[0];
  for (const name of ['Coverage A', 'Coverage B']) {
    await store.mutateActionInDatabase('desktop-customer-save', { ...actor, name, salesRep: seed.salesReps[0].name });
  }
  [customer, otherCustomer] = read("SELECT id, name, sales_rep AS salesRep FROM customer WHERE name IN ('Coverage A','Coverage B') ORDER BY name");

  if (selected === 'settled-adjustment') {
    at('2026-07-02');
    await adjustment('2026-06', 50000);
    await generateAndSettle('2026-06');
    await rejectsAtomically('desktop-commission-adjustment-save', { customerId: customer.id,
      currencyCode: 'NGN', period: '2026-06', amount: 10000 }, 'COMMISSION_PAYABLE_LOCKED');
    await adjustment('2026-07', 10000);
    await adjustment('2026-06', 125, 'USD');
    await adjustment('2026-06', 1000, 'NGN', otherCustomer.id);
    await adjustment('2026-06', -1000);
    assert.equal((await generate('2026-06', { reopenReviewed: true })).payableCount, 2);
    await review('2026-06');
    await settleAll('2026-06');
    await close('2026-06');
    assert.equal(account().available_balance, 49000, 'A settled tuple must not be paid again');
    assert.equal(account('USD').available_balance, 125);
    assert.equal(account('NGN', otherCustomer.id).available_balance, 1000);
    at('2026-08-02');
    await generateAndSettle('2026-07');
    assert.equal(account().available_balance, 59000, 'An open-period supplement remains settleable');
  } else if (selected === 'review-coverage' || selected === 'close-coverage') {
    at('2026-07-02');
    await adjustment('2026-06', 50000);
    await generate('2026-06');
    if (selected === 'close-coverage') { await review('2026-06'); await settleAll('2026-06'); }
    await adjustment('2026-06', 125, 'USD');
    await adjustment('2026-06', 1000, 'NGN', otherCustomer.id);
    await rejectsAtomically(selected === 'review-coverage' ? 'desktop-commission-period-review' : 'desktop-commission-period-close',
      { period: '2026-06' }, 'COMMISSION_PAYABLE_STALE');
    const generated = await generate('2026-06', { reopenReviewed: selected === 'close-coverage' });
    assert.equal(generated.payableCount, selected === 'close-coverage' ? 2 : 3);
    // A legacy void row is not coverage for a positive current entitlement.
    write("UPDATE customer_commission_payable SET status='void' WHERE customer_id=? AND currency_code='USD'", [customer.id]);
    await rejectsAtomically('desktop-commission-period-review', { period: '2026-06' }, 'COMMISSION_PAYABLE_STALE');
    await generate('2026-06');
    await review('2026-06');
    await settleAll('2026-06');
    await close('2026-06');
    assert.equal(account().available_balance, 50000);
    assert.equal(account('USD').available_balance, 125);
    assert.equal(account('NGN', otherCustomer.id).available_balance, 1000);
  } else if (selected === 'legacy-settled-gap') {
    at('2026-07-02');
    await adjustment('2026-06', 50000);
    const [payable] = await generateAndSettle('2026-06');
    write("UPDATE customer_commission_payable SET payload_json=json_remove(payload_json,'$.deferredAmount','$.basisFingerprint') WHERE id=?", [payable.id]);
    write("UPDATE customer_commission_ledger SET payload_json=json_remove(payload_json,'$.grossDeferred') WHERE event_key=?",
      ['customer-commission:settlement:' + payable.id]);
    // A healthy legacy payable without the new fields can still close/review.
    assert.equal((await generate('2026-06', { reopenReviewed: true })).payableCount, 0);
    await review('2026-06');
    write(`INSERT INTO customer_commission_ledger (event_key,customer_id,customer_name_snapshot,period,event_type,
      occurred_at,currency_code,earned_amount,deferred_amount,status,source_type,source_id,actor,created_at,payload_json)
      VALUES ('legacy-omitted-deferred',?,?,'2026-06','adjustment',?,'NGN',10000,10000,'posted','historical_repair','fixture','test',?,'{}')`,
    [customer.id, customer.name, fixedNow, fixedNow]);
    await rejectsAtomically('desktop-commission-period-generate', { period: '2026-06', reopenReviewed: true }, 'HISTORICAL_COMMISSION_REVIEW_REQUIRED');
    await rejectsAtomically('desktop-commission-period-close', { period: '2026-06' }, 'HISTORICAL_COMMISSION_REVIEW_REQUIRED');
    write("UPDATE customer_commission_period SET status='generated' WHERE period='2026-06'");
    await rejectsAtomically('desktop-commission-period-review', { period: '2026-06' }, 'HISTORICAL_COMMISSION_REVIEW_REQUIRED');
    assert.equal(account().available_balance, 50000);
    const issues=await store.queryDatabaseList({module:'historicalRepairIssues',historyRepairAuthorized:true,page:1,pageSize:100});
    const issue=issues.rows.find(row=>row.kind==='settled-deferred');
    assert(issue,'Previously stranded adjustments must appear in the administrator review queue');
    const preview=await store.mutateHistoryRepairInDatabase('desktop-history-repair-preview',{
      ...actor,issueKey:issue.issueKey,historyRepairAuthorized:true});
    assert.equal(preview.canApply,false,'Actual external payment must not be guessed from a deferred mismatch');
    assert.equal(account().available_balance,50000);
  } else if (selected === 'recovery') {
    at('2026-07-02');
    await adjustment('2026-05', -50000);
    await adjustment('2026-06', 50000);
    await generateAndSettle('2026-05');
    assert.equal(account().recovery_balance, 50000, 'Recovery-only zero settlement must not consume unearned money');
    const [payable] = await generateAndSettle('2026-06');
    assert.equal(payable.net_payable, 0);
    assert.deepEqual(account(), { available_balance: 0, recovery_balance: 0 });
    await close('2026-05');
    await rejectsAtomically('desktop-commission-adjustment-save', { customerId: customer.id,
      currencyCode: 'NGN', period: '2026-06', amount: 100 }, 'COMMISSION_PAYABLE_LOCKED');
    await adjustment('2026-07', -10000);
    await close('2026-06');
    await adjustment('2026-07', 5000);
    at('2026-08-02');
    await generateAndSettle('2026-07');
    assert.deepEqual(account(), { available_balance: 0, recovery_balance: 5000 });
    assert.equal((await generate('2026-07', { reopenReviewed: true })).payableCount, 0);
    await review('2026-07');
    await close('2026-07');
    await adjustment('2026-08', 10000);
    at('2026-09-02');
    await generateAndSettle('2026-08');
    assert.deepEqual(account(), { available_balance: 5000, recovery_balance: 0 });
  } else if (selected === 'history-recovery') {
    await assign('product_rate');
    at('2026-06-15');
    const a = await order(10); await collect(a, 1000000);
    at('2026-07-02'); await generateAndSettle('2026-06', 'offline_paid'); await close('2026-06');
    const b = await order(10); await collect(b, 1000000);
    await store.mutateActionInDatabase('desktop-return-save', { ...actor, customer: customer.name, salesRep: customer.salesRep,
      sourceOrderNo: a.orderNo, items: [{ goodsId: goods.id, sourceOrderLineId: a.items[0].lineId, quantity: 10, unitPrice: 100000 }] });
    at('2026-08-02'); const [payable] = await generateAndSettle('2026-07');
    write("UPDATE customer_commission_ledger SET deferred_amount=0,recovery_delta=0,payload_json=json_remove(payload_json,'$.recoveryOffset') WHERE event_key=?",
      ['customer-commission:settlement:' + payable.id]);
    write('UPDATE customer_commission_account SET recovery_balance=50000 WHERE customer_id=? AND currency_code=?', [customer.id, 'NGN']);
    await repair('payable-recovery');
    assert.equal(account().recovery_balance, 0);
    await close('2026-07');
    const c = await order(10); const collected = await collect(c, 1000000);
    assert.equal(collected.paymentRecord.commissionRecoveryApplied || 0, 0);
    assert.equal(collected.paymentRecord.commissionDeferred, 50000);
  } else {
    await assign(); at('2026-06-15');
    const a = await order(6), b = await order(5);
    await collect(a, 600000); await collect(b, 500000);
    if (selected === 'history-open') {
      await removeOrder(a);
      write("UPDATE customer_commission_ledger SET earned_amount=-18000,deferred_amount=-18000,payload_json='{}' WHERE order_id=? AND event_type='deletion'", [a.id]);
      at('2026-07-02'); await generate('2026-06');
      await repair('monthly-lifecycle');
      await rejectsAtomically('desktop-commission-period-review', { period: '2026-06' }, 'COMMISSION_PAYABLE_STALE');
      await generate('2026-06'); await review('2026-06');
      const [payable] = await settleAll('2026-06');
      assert.equal(payable.net_payable, 15000);
      await close('2026-06');
    } else {
      at('2026-07-02'); await generateAndSettle('2026-06', 'offline_paid');
      await removeOrder(a);
      const c = await order(10); const collected = await collect(c, 1000000);
      assert.equal(collected.paymentRecord.commissionRecoveryApplied, 40000);
      assert.equal(collected.paymentRecord.commissionDeferred, 10000);
      await store.mutateDesktopOrderRestoreInDatabase({ ...actor, orderNo: a.orderNo });
      await removeOrder(a);
      await close('2026-06');
      at('2026-08-02'); const [payable] = await generateAndSettle('2026-07');
      assert.equal(payable.net_payable, 10000);
      await close('2026-07');
      assert.deepEqual(account(), { available_balance: 10000, recovery_balance: 0 });
    }
  }
  assert.deepEqual(read('PRAGMA foreign_key_check'), []);
  console.log(JSON.stringify({ case: selected, engine, status: 'passed' }));
}

run().catch(error => { console.error(error); process.exitCode = 1; });
process.once('exit', () => {
  const resolved = path.resolve(dataRoot);
  assert(path.basename(resolved).startsWith('business-manager-commission-coverage-'));
  assert.equal(path.dirname(resolved), temporaryRoot);
  try { fs.rmSync(resolved, { recursive: true, force: true }); } catch (_) {}
});
