'use strict';
const assert = require('node:assert/strict'), path = require('node:path'), crypto = require('node:crypto');
if (process.argv.includes('--native') && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const helper = require('./store-source-fixture.cjs');
const sources = ['src/store.js', 'src/store/business-currency-lock.js', 'src/shared/mobile-order.js'];
const snapshot = helper.captureStability(sources, [__filename, 'fixtures/money-v2-runtime.cjs']);
const record = { name: 'business-currency-lock', engine: process.argv.includes('--native') ? 'better-sqlite3' : 'node:sqlite', checks: [],
  qualification: 'Isolated real disk SQLite actions, exact config detail route and independent relational reads; no real GUI or scale acceptance.' };
let fixture, api;
const actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
function check(name, fn) { fn(); record.checks.push({ name, passed: true }); }
async function read(sql, params = {}) { const sqlite = await api.openSqliteDatabase(false); try { return api.sqlRows(sqlite.db, sql, params); } finally { sqlite.db.close(); } }
async function book() {
  const output = {};
  for (const table of ['system_config', 'sales_order', 'sales_order_item', 'order_payment', 'goods', 'stock_history', 'audit_log', 'business_no_counter', 'dashboard_revision', 'app_meta']) {
    output[table] = crypto.createHash('sha256').update(JSON.stringify(await read('SELECT * FROM ' + table + ' ORDER BY rowid'))).digest('hex');
  }
  return output;
}
(async () => {
  let bodyError;
  try {
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true }); record.directory = fixture.root;
    process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0'; process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = process.argv.includes('--native') ? '0' : '1';
    api = helper.compileStore('openSqliteDatabase,sqlRows', fixture.root).api;
    const store = fixture.store, action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
    const config = JSON.parse((await read("SELECT payload_json FROM system_config WHERE code='currency_code'"))[0].payload_json);
    const change = value => action('desktop-system-record-save', { ...config, entity: 'configs', value });
    const detail = () => store.queryDatabaseDetail({ module: 'configs', rowId: config.id });
    const initial = await detail(); check('Config detail exposes unlocked setup state', () => assert.equal(initial.row.businessCurrencyLocked, false));
    await change('CNY'); await change('USD');
    const current = await read("SELECT value FROM system_config WHERE code='currency_code'"); check('Corrected currency is persisted', () => assert.equal(current[0].value, 'USD'));
    const category = await action('desktop-goods-category-save', { name: 'Fixed Currency' });
    await action('desktop-sales-rep-save', { name: 'Fixed Rep', baseSalary: '0', commissionRate: 0 });
    await action('desktop-customer-save', { name: 'Fixed Buyer', salesRep: 'Fixed Rep' });
    const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Fixed Item', size: '8', color: 'NATURE', originalPrice: '12.34', stock: 10 });
    const setupDetail = await detail(); check('Catalog and contacts remain setup', () => assert.equal(setupDetail.row.businessCurrencyLocked, false));
    const legacy = await api.openSqliteDatabase(false);
    try {
      legacy.db.run('BEGIN');
      legacy.db.run("UPDATE customer SET payload_json=json_set(payload_json,'$.commissionRecoveryBalance',23) WHERE name='Fixed Buyer'");
      check('Legacy recovery debt locks even before a currency account has been migrated', () =>
        assert.equal(require('../src/store/business-currency-lock').isLocked(legacy.db, api.sqlRows), true));
    } finally { legacy.db.run('ROLLBACK'); legacy.db.close(); }
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Fixed Buyer', items: [{ goodsId: goods.id, quantity: 1 }], ...actor })).order;
    const orderRows = await read('SELECT order_amount,paid_amount,financial_effective FROM sales_order WHERE id=$id', { $id: order.id });
    check('An unpaid first order is formal business', () => assert.deepEqual(orderRows, [{ order_amount: 1234, paid_amount: 0, financial_effective: 0 }]));
    const lockedDetail = await detail(); check('Config detail is locked immediately after first order', () => assert.equal(lockedDetail.row.businessCurrencyLocked, true));
    const before = await book();
    for (const payload of [{ ...config, entity: 'configs', value: 'CNY' }, { id: config.id, entity: 'configs', code: 'unrelated', value: 'NGN', settings: { businessCurrencyLocked: false } }]) {
      await assert.rejects(action('desktop-system-record-save', payload), { code: 'BUSINESS_CURRENCY_LOCKED' });
    }
    const after = await book(); check('Rejected code and identity-forgery changes are fully atomic', () => assert.deepEqual(after, before));
    await change('USD');
    const savedSame = await detail(); check('Saving the existing currency is still allowed', () => assert.equal(savedSame.row.value, 'USD'));
    await store.mutateDesktopOrderDeleteInDatabase({ orderNo: order.orderNo, reason: 'Isolated lock persistence', ...actor });
    await assert.rejects(change('CNY'), { code: 'BUSINESS_CURRENCY_LOCKED' });
    const deletedDetail = await detail(); check('Deleting the first order cannot unlock the ledger', () => assert.equal(deletedDetail.row.businessCurrencyLocked, true));
    const backup = await store.queryBusinessBackupSnapshot();
    check('Business backup retains the committed lock', () => assert.equal(JSON.parse(backup.snapshot.meta.settings_json).businessCurrencyLocked, true));
    await store.importStateAndAiSnapshot(null, null, null, backup.snapshot);
    await assert.rejects(change('CNY'), { code: 'BUSINESS_CURRENCY_LOCKED' });
    const restored = await detail(); check('Backup restore preserves lock and currency', () => { assert.equal(restored.row.businessCurrencyLocked, true); assert.equal(restored.row.value, 'USD'); });
    record.assertionsCompleted = true;
  } catch (error) { bodyError = error; }
  finally { record.directory ||= helper.fixtureDirectory('business-currency-lock-failed'); await helper.finalize(record, bodyError, async () => { await fixture?.store.closeStoreWorkerConnections?.(); }, snapshot); }
})().catch(error => helper.failEarly(error, 'business-currency-lock'));
