'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 180000
  });
  if (result.error) console.error(result.error.stack);
  process.exit(result.status ?? 1);
}

async function exercise(store, SQL, unit, prepareMigration = false) {
  const actor = { actor: 'admin', actorId: 1 };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...actor, ...payload });
  const repair = (name, payload) => store.mutateHistoryRepairInDatabase('desktop-history-repair-' + name, { ...actor, historyRepairAuthorized: true, ...payload });
  const file = store.getSqliteStorePath();
  function usingDatabase(filename, callback, write = false) {
    const database = new SQL.Database(fs.readFileSync(filename));
    try {
      const read = (sql, params = []) => {
        const statement = database.prepare(sql);
        try { statement.bind(params); const rows = []; while (statement.step()) rows.push(statement.getAsObject()); return rows; }
        finally { statement.free(); }
      };
      const result = callback(database, read);
      if (write) fs.writeFileSync(filename, Buffer.from(database.export()));
      return result;
    } finally { database.close(); }
  }
  const tables = ['sales_order','order_payment','order_payment_item_allocation','return_order','return_order_item','customer','customer_return_account','goods','stock_history','customer_commission_ledger','finance_transaction','business_no_counter','audit_log'];
  const snapshot = (filename = file) => usingDatabase(filename, (_database, read) => Object.fromEntries(tables.map(table => [table, read('SELECT * FROM ' + table + ' ORDER BY rowid')])));
  const category = await action('desktop-goods-category-save', { name: 'Return review category' });
  await action('desktop-sales-rep-save', { name: 'Review rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Review buyer', salesRep: 'Review rep', returnBalance: '0', commissionBalance: '0' });
  const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Return review goods', size: '8', color: 'NATURE', stock: 20, originalPrice: '1000', customerCommissionRate: 0 });
  const order = (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: 'Review buyer', items: [{ goodsId: goods.id, quantity: 5 }] })).order;
  const returned = (await action('desktop-return-save', { customer: 'Review buyer', sourceOrderNo: order.orderNo,
    items: [{ goodsId: goods.id, sourceOrderLineId: order.items[0].lineId, quantity: 3, unitPrice: '1000', size: '8', color: 'NATURE' }] })).row;
  const issues = () => store.queryDatabaseList({ module: 'historicalRepairIssues', historyRepairAuthorized: true, page: 1, pageSize: 50, filters: { search: returned.returnNo } });
  assert.deepEqual((await issues()).rows, [], 'A return before the first payment is not itself a historical error');
  await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, parts: { cashAmount: '0' }, collection: true, allowZero: true });
  const amount = 3000 * unit, payable = 5000 * unit, key = 'return-settlement:' + returned.id;
  usingDatabase(file, (database, read) => {
    database.run('BEGIN');
    const record = JSON.parse(read('SELECT payload_json FROM return_order WHERE id=?', [returned.id])[0].payload_json);
    for (const field of ['returnSettlementVersion','receivableReduction','paymentCoverage','returnAccountCreditAmount','cashRefundableAmount','offlineRefundAmount','commissionBalanceRestored']) delete record[field];
    record.deductionAmount = amount;
    const audit = read("SELECT id,payload_json FROM audit_log WHERE entity_type='returns' AND entity_no=?", [returned.returnNo])[0];
    const auditPayload = JSON.parse(audit.payload_json);
    if (auditPayload.after) auditPayload.after = record;
    auditPayload.afterJson = JSON.stringify(record);
    auditPayload.detail = { ...auditPayload.detail, deductionAmount:amount, grossReturnAmount:amount };
    database.run('UPDATE audit_log SET payload_json=? WHERE id=?', [JSON.stringify(auditPayload), audit.id]);
    database.run('UPDATE return_order SET deduction_amount=?,receivable_reduction=0,payload_json=? WHERE id=?', [amount, JSON.stringify(record), returned.id]);
    database.run("UPDATE sales_order SET return_receivable_reduction=0,arrears_amount=?,payload_json=json_remove(json_set(payload_json,'$.arrearsAmount',?),'$.returnReceivableReduction') WHERE id=?", [payable, payable, order.id]);
    database.run("UPDATE customer SET return_balance=?,payload_json=json_set(payload_json,'$.returnBalance',?) WHERE id=?", [amount, amount, order.customerId]);
    database.run('UPDATE customer_return_account SET available_balance=? WHERE customer_id=?', [amount, order.customerId]);
    database.run('COMMIT');
  }, true);
  const original = snapshot();
  assert((await issues()).rows.some(row => row.issueKey === key));
  const diagnose = require('../src/store/history-return-settlement').diagnose;
  for (const [label, sql, values] of [
    ['positive original payment','UPDATE order_payment SET cash_amount=1 WHERE order_id=?',[order.id]],
    ['used return balance','UPDATE order_payment SET return_deduction=1 WHERE customer_id=?',[order.customerId]],
    ['insufficient return balance','UPDATE customer_return_account SET available_balance=0 WHERE customer_id=?',[order.customerId]],
    ['mismatched line value','UPDATE return_order_item SET amount=amount+1 WHERE return_id=?',[returned.id]],
    ['missing original audit',"DELETE FROM audit_log WHERE entity_type='returns' AND entity_no=?",[returned.returnNo]],
    ['conflicting audit amount',"UPDATE audit_log SET payload_json=json_set(payload_json,'$.detail.deductionAmount',0) WHERE entity_type='returns' AND entity_no=?",[returned.returnNo]],
    ['closed original period',"INSERT INTO customer_commission_period(period,status,business_time_zone) VALUES(substr(?,1,7),'closed','Africa/Lagos')",[returned.date]]
  ]) {
    usingDatabase(file, (database, read) => {
      database.run(sql, values);
      const rowReader = (_database, query, parameters = {}) => read(query, parameters);
      const scalar = (_database, query, parameters = {}, fallback) => Object.values(read(query, parameters)[0] || {})[0] ?? fallback;
      const bytes = Buffer.from(database.export());
      const diagnosis = diagnose(database, returned.id, rowReader, scalar);
      assert.equal(diagnosis.proposal, null, label);
      assert.match(diagnosis.reason, /核对|证据/);
      assert.deepEqual(Buffer.from(database.export()), bytes, 'Diagnosis must not mutate ' + label);
    });
  }
  await assert.rejects(() => store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, cashAmount: '1000', collection: true }), { code: 'RETURN_FUNDS_HISTORY_REVIEW' });
  assert.deepEqual(snapshot(), original);
  const preview = await repair('preview', { issueKey: key });
  assert.equal(preview.canApply, true, preview.reason);
  assert.deepEqual(preview.proposal.before, { returnBalance: amount, arrearsAmount: payable });
  assert.deepEqual(preview.proposal.after, { returnBalance: 0, arrearsAmount: 2000 * unit });
  assert.deepEqual(snapshot(), original);
  if (prepareMigration) return { key, customerId:order.customerId, returnNo:returned.returnNo,
    auditJson:original.audit_log.find(row=>row.entity_type==='returns' && row.entity_no===returned.returnNo).payload_json };
  const confirm = { previewId: preview.previewId, evidenceHash: preview.evidenceHash };
  await assert.rejects(() => repair('confirm', confirm), /确认/);
  assert.deepEqual(snapshot(), original);
  const applied = await repair('confirm', { ...confirm, confirmAmounts: true });
  assert(applied.repaired);
  assert.deepEqual(snapshot(applied.backupPath), original, 'Backup must contain the original, uncorrected business facts');
  const after = snapshot();
  assert.equal(after.sales_order[0].arrears_amount, 2000 * unit);
  assert.equal(after.sales_order[0].return_receivable_reduction, amount);
  assert.equal(after.return_order[0].deduction_amount, 0);
  assert.equal(after.return_order[0].receivable_reduction, amount);
  assert.equal(after.customer_return_account[0].available_balance, 0);
  for (const table of ['goods','stock_history','order_payment','order_payment_item_allocation','return_order_item','customer_commission_ledger','finance_transaction','business_no_counter']) assert.deepEqual(after[table], original[table], table);
  await repair('confirm', { ...confirm, confirmAmounts: true });
  assert.deepEqual(snapshot(), after, 'Replaying a confirmed repair must be idempotent');
  assert(!(await issues()).rows.some(row => row.issueKey === key));
  await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, cashAmount: '2000', collection: true });
  assert.equal(snapshot().sales_order[0].arrears_amount, 0);
}

async function run(format) {
  const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
  const create = require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture;
  let root, store, previous;
  const migrating = format === 'migrated-usd', currency = migrating ? 'USD' : 'NGN';
  try {
    const fixture = await create({ currency, native, ...(format !== 'v2' ? { beforeMigration: async current => {
      store = current; root = process.env.BUSINESS_MANAGER_USER_DATA;
      previous = await exercise(current, SQL, 1, migrating);
      return migrating ? { currencyResolutions: { ['customer:' + previous.customerId]: currency } } : {};
    } } : {}) });
    root = fixture.root; store = fixture.store;
    if (format === 'v2') await exercise(store, SQL, 100);
    if (migrating) {
      const readAudit = () => fixture.readTable('audit_log').find(row=>row.entity_type==='returns' && row.entity_no===previous.returnNo).payload_json;
      const migratedAudit = readAudit();
      const originalAudit = JSON.parse(previous.auditJson), auditView = JSON.parse(migratedAudit);
      assert.equal(auditView.beforeJson,originalAudit.beforeJson);
      assert.equal(auditView.afterJson,originalAudit.afterJson);
      assert.deepEqual(auditView.detail,originalAudit.detail);
      const record=JSON.parse(fixture.readTable('return_order')[0].payload_json);
      assert.match(record.legacyRegistrationDigest,/^[a-f0-9]{64}$/);
      assert.equal(record.deductionAmount,300000);
      const repair=(name,payload)=>store.mutateHistoryRepairInDatabase('desktop-history-repair-'+name,{...payload,historyRepairAuthorized:true,actorId:1,actor:'admin'});
      const preview=await repair('preview',{issueKey:previous.key});
      assert.equal(preview.canApply,true,preview.reason);
      assert.deepEqual(preview.proposal.before,{returnBalance:300000,arrearsAmount:500000});
      assert.deepEqual(preview.proposal.after,{returnBalance:0,arrearsAmount:200000});
      const confirm={previewId:preview.previewId,evidenceHash:preview.evidenceHash,confirmAmounts:true};
      assert((await repair('confirm',confirm)).repaired);
      assert.equal(readAudit(),migratedAudit);
      assert.equal(fixture.readTable('return_order')[0].receivable_reduction,300000);
      assert.equal(fixture.readTable('customer_return_account')[0].available_balance,0);
      assert((await repair('confirm',confirm)).alreadyApplied);
      await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
    }
    console.log('HISTORY_UNPAID_RETURN_REPAIR_PASS ' + format);
  } finally {
    if (store) await store.closeStoreWorkerConnections();
    if (root) {
      const resolved = fs.realpathSync(root);
      assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
      assert(path.basename(resolved).startsWith('business-manager-money-v2-runtime-'));
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
}

if (process.argv[2] === '--case') run(process.argv[3]).catch(error => { console.error(error.stack); process.exitCode = 1; });
else for (const format of ['v1','v2','migrated-usd']) {
  const result = spawnSync(process.execPath, [__filename,'--case',format,...(native ? ['--native'] : [])], { env: process.env, windowsHide: true, stdio: 'inherit', timeout: 90000 });
  if (result.error) console.error(result.error.stack);
  if (result.status !== 0) process.exitCode = 1;
}
