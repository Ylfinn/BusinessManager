'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
if (process.argv.includes('--native') && !process.versions.electron) {
  const r = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' }); process.exit(r.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), access = require('../src/store/commission-preview-access');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-commission-preview-access-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
try {
  db.run(`CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE customer_commission_ledger(id INTEGER PRIMARY KEY,customer_id INTEGER,period TEXT,currency_code TEXT,rule_version_id INTEGER,
      status TEXT,event_type TEXT,base_amount INTEGER,recovery_delta INTEGER,payload_json TEXT);
    CREATE INDEX idx_old_customer_period ON customer_commission_ledger(customer_id,period);
    BEGIN`);
  const insert = db.native.prepare('INSERT INTO customer_commission_ledger VALUES(?,?,?,?,?,?,?,?,?,?)'), expected = [];
  for (let id = 1; id <= 12000; id++) {
    const row = { id, customer: id%3 ? 1 : 2, period: id%2 ? '2026-10' : '2026-11', currency: id%5 ? 'NGN' : 'USD',
      rule: id%2+1, status: ['posted','settled','void'][id%3], event: ['earn','adjustment','settlement','balance_payment'][id%4],
      base: id%29, recovery: id%2 ? -3 : 7, payload: 'Historical immutable evidence '.repeat(50) + id };
    insert.run(row.id,row.customer,row.period,row.currency,row.rule,row.status,row.event,row.base,row.recovery,row.payload); expected.push(row);
  }
  db.run('COMMIT');
  db.run('ALTER TABLE customer_commission_ledger ADD COLUMN order_id INTEGER; UPDATE customer_commission_ledger SET order_id=id%10+1;');
  const recovery = "SELECT COALESCE(SUM(recovery_delta),0) AS amount FROM customer_commission_ledger WHERE customer_id=$customer AND currency_code=$currency AND status IN ('posted','settled')";
  const base = "SELECT COALESCE(SUM(base_amount),0) AS amount FROM customer_commission_ledger WHERE customer_id=$customer AND period=$period AND currency_code=$currency AND rule_version_id=$rule AND status IN ('posted','settled') AND event_type NOT IN ('settlement','balance_payment')";
  const tablePage = Number(native.scalar(db, "SELECT rootpage FROM sqlite_master WHERE name='customer_commission_ledger'"));
  const payloads = native.sqlRows(db, 'SELECT id,payload_json FROM customer_commission_ledger ORDER BY id');
  access.ensure(db); access.ensure(db);
  const orderPeriod="SELECT period FROM customer_commission_ledger WHERE order_id=$id AND event_type IN ('earn','monthly_delta') ORDER BY id LIMIT 1";
  assert(native.sqlRows(db,'EXPLAIN QUERY PLAN '+orderPeriod,{$id:1}).some(row=>row.detail.includes('COVERING INDEX idx_commission_preview_v1_order_parent')));
  const periodQuery=orderPeriod.replace('FROM customer_commission_ledger','FROM customer_commission_ledger INDEXED BY idx_commission_preview_v1_order_parent');
  for(const id of [1,2,8,999]) assert.deepEqual(native.sqlRows(db,periodQuery,{$id:id}),native.sqlRows(db,orderPeriod.replace('FROM customer_commission_ledger','FROM customer_commission_ledger NOT INDEXED'),{$id:id}));
  for (const customer of [1,2,999]) for (const currency of ['NGN','USD']) for (const period of ['2026-10','2026-11']) {
    const params = { $customer: customer, $currency: currency, $period: period, $rule: 1 };
    const allowed = expected.filter(row => row.customer===customer && row.currency===currency && ['posted','settled'].includes(row.status));
    assert.equal(native.scalar(db,recovery,params),allowed.reduce((sum,row)=>sum+row.recovery,0));
    assert.equal(native.scalar(db,base,params),allowed.filter(row=>row.period===period && row.rule===1 && !['settlement','balance_payment'].includes(row.event)).reduce((sum,row)=>sum+row.base,0));
    for (const query of [recovery,base]) {
      const plan = native.sqlRows(db,'EXPLAIN QUERY PLAN '+query,params);
      assert(plan.some(row=>row.detail.includes('COVERING INDEX idx_commission_preview_v1_')),JSON.stringify(plan));
      const vm = native.sqlRows(db,'EXPLAIN '+query,params), tableCursors=vm.filter(row=>row.opcode==='OpenRead' && Number(row.p2)===tablePage).map(row=>row.p1);
      assert(!vm.some(row=>row.opcode==='Column' && tableCursors.includes(row.p1)), 'Historical payload must not be read to calculate a preview');
    }
  }
  assert.deepEqual(native.sqlRows(db,'SELECT id,payload_json FROM customer_commission_ledger ORDER BY id'),payloads);
  db.run('DROP INDEX idx_commission_preview_v1_recovery'); access.ensure(db);
  assert.equal(native.scalar(db,"SELECT COUNT(*) FROM sqlite_master WHERE name='idx_commission_preview_v1_recovery'"),1);
  console.log('COMMISSION_PREVIEW_ACCESS_PASS',root);
} finally {db.close();}
