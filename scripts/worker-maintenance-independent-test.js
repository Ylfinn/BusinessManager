'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os');
const path = require('node:path'), crypto = require('node:crypto'), Module = require('node:module');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
const repository = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-maintenance-review-'));
const dataRoot = path.join(root, 'data'); fs.mkdirSync(dataRoot);
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
if (process.argv.includes('--builtin')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const releaseConfig = path.join(root, 'release.json');
fs.writeFileSync(releaseConfig, JSON.stringify({ dataContract: require('../src/shared/update-data-contract').contractForMode('v2') }));
process.env.BUSINESS_MANAGER_RELEASE_CONFIG = releaseConfig;
const { DatabaseSync } = require('node:sqlite');
const outputDirectory = require('./test-evidence-path').validationPath('business'); fs.mkdirSync(outputDirectory, { recursive: true });
const evidencePath = path.join(outputDirectory, `worker-maintenance-${native ? 'native' : 'builtin'}-${Date.now().toString(36)}.json`);
const sourceFiles = ['src/store/desktop-store.js', 'src/store/maintenance-worker.js', 'src/store/worker-adapter.js', 'src/store/worker-pool.js',
  'src/store/worker-runtime.js', 'src/store/worker-control.js', 'src/store/rpc-protocol.js', 'src/store/runtime-environment.js',
  'src/store/sqlite-driver.js', 'src/store/maintenance-sqlite.js', 'src/store/physical-restore.js', 'src/store/database-maintenance-lease.js', 'src/store.js'];
const hashes = () => Object.fromEntries(sourceFiles.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, name))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), kind: 'independent-real-maintenance-worker-restore', root, beforeHashes: hashes(), observations: [] };
const originalLoad = Module._load;
Module._load = function(name, ...args) {
  if (name === 'electron') return { app: { isPackaged: false, getVersion: () => '0.0.0-independent', getAppPath: () => repository,
    getPath: key => key === 'userData' ? dataRoot : key === 'temp' || key === 'appData' ? root : os.homedir() } };
  return originalLoad.call(this, name, ...args);
};
const store = require('../src/store/desktop-store');
const file = path.join(dataRoot, 'business-manager.sqlite');
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
const context = { system: true, actorKey: 'independent-maintenance', sessionGeneration: 'maintenance-session' };
const call = (method, ...args) => { evidence.lastRequest = { method }; return store.withStoreRequestContext(context, () => store[method](...args)); };
const mutate = (action, payload) => call('mutateActionInDatabase', action, { ...payload, ...actor });
function rows(sqlText, parameters = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sqlText).all(...parameters).map(row => ({ ...row })); } finally { db.close(); }
}
const financial = () => ({ cash: rows('SELECT COALESCE(SUM(cash_amount),0) AS cash FROM order_payment')[0].cash,
  payments: rows('SELECT COUNT(*) AS count FROM order_payment')[0].count,
  generation: rows("SELECT value FROM app_meta WHERE key='ledger_generation'")[0].value,
  counters: rows('SELECT counter_key,max_no FROM business_no_counter ORDER BY counter_key') });
function save() { evidence.afterHashes = hashes(); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
(async () => {
  try {
    store.configureDesktopStore({ onRuntimeState() {} });
    await store.startStoreWorkers();
    evidence.driver = require('../src/store/sqlite-driver').nativeDriverStatus();
    if (native) assert.equal(evidence.driver.driver, 'better-sqlite3');
    const state = await call('queryRuntimeState');
    await mutate('desktop-system-record-save', { ...state.configs.find(row => row.code === 'currency_code'), entity: 'configs', value: 'USD' });
    const setup = await call('mutateCustomerCommissionInDatabase', 'desktop-commission-preset-apply', { mode: 'disabled', ...actor });
    await call('mutateCustomerCommissionInDatabase', 'desktop-commission-setup-confirm', { versionId: setup.versionId, confirmed: true, ...actor });
    const category = await mutate('desktop-goods-category-save', { name: 'Maintenance category' });
    await mutate('desktop-sales-rep-save', { name: 'Maintenance Rep', commissionRate: 0, baseSalary: '0' });
    await mutate('desktop-customer-save', { name: 'Maintenance Buyer', salesRep: 'Maintenance Rep' });
    const goods = await mutate('desktop-goods-save', { categoryId: category.id, name: 'Maintenance item', size: '8', color: 'NATURE', originalPrice: '10.00', stock: 100 });
    const order = (await call('mutateDesktopOrderCreateInDatabase', { customer: 'Maintenance Buyer', items: [{ goodsId: goods.id, quantity: 10 }], ...actor })).order;
    const pay = amount => call('mutateOrderPaymentInDatabase', { orderNo: order.orderNo, cashAmount: amount, collection: true, ...actor });
    await pay('10.00');
    const backupPath = path.join(root, 'selected-backup.sqlite');
    const backup = await call('createVerifiedOnlineDatabaseBackup', file, backupPath);
    assert.equal(backup.quickCheck, 'ok'); assert.equal(financial().cash, 1000);
    await pay('20.00');
    const before = financial(); assert.equal(before.cash, 3000);
    const snapshot = await call('createReportReadSnapshot');
    const snapshotRows = await snapshot.query('list', { module: 'orderManage', page: 1, pageSize: 30 });
    const ordinaryRows = await call('queryDatabaseList', { module: 'orderManage', page: 1, pageSize: 30 });
    evidence.observations.push({ stage: 'snapshot-created-before-maintenance', before, ordinaryRows, snapshotRows }); save();
    assert.equal(snapshotRows.rows[0].paidAmount, 3000);
    const snapshotRoot = path.join(dataRoot, '.report-snapshots');
    assert(fs.readdirSync(snapshotRoot).length > 0);
    let replacementReached = false;
    const restored = await call('restoreDatabaseFileFromBackup', backupPath, { reason: 'independent-worker-restore', beforeReplace: async () => {
      replacementReached = true;
      assert.equal(store.storeWorkerStatus().state, 'closed');
      assert.equal(fs.readdirSync(snapshotRoot).length, 0, 'Draining readers must release their immutable snapshots');
      await assert.rejects(pay('1.00'), error => error.code === 'DATABASE_MAINTENANCE_BUSY' && error.outcome === 'not-committed');
      assert.deepEqual(financial(), before, 'The actual ledger must stay unchanged before replacement');
    } });
    assert.equal(replacementReached, true); assert.equal(restored.restored, true);
    const after = financial(); assert.equal(after.cash, 1000); assert.equal(after.payments, 1); assert.notEqual(after.generation, before.generation);
    const highWater = new Map(after.counters.map(row => [row.counter_key, row.max_no]));
    for (const row of before.counters) assert(highWater.get(row.counter_key) >= row.max_no, 'Restoring an old backup must preserve current number high-water marks');
    assert.equal(store.storeWorkerStatus().state, 'running');
    await assert.rejects(snapshot.query('list', { module: 'orderManage', page: 1, pageSize: 30 }), error => error.code === 'DB_RPC_HANDLE_EXPIRED');
    evidence.observations.push({ stage: 'restore-drains-pool-and-snapshots-before-replacement', before, after, restored }); save();
    await pay('5.00'); assert.equal(financial().cash, 1500);
    const beforeRejected = financial(); let rejectedAtBoundary = false;
    await assert.rejects(call('restoreDatabaseFileFromBackup', backupPath, { beforeReplace() {
      rejectedAtBoundary = true; throw Object.assign(Error('Independent revoked restore context'), { code: 'SESSION_EXPIRED', status: 401 });
    } }), error => error.code === 'SESSION_EXPIRED' && error.outcome === 'not-committed');
    assert.equal(rejectedAtBoundary, true); assert.deepEqual(financial(), beforeRejected);
    assert.equal(store.storeWorkerStatus().state, 'running');
    await pay('1.00'); assert.equal(financial().cash, 1600);
    evidence.observations.push({ stage: 'rejected-maintenance-leaves-ledger-and-restarts-workers', before: beforeRejected, after: financial() });
    evidence.passed = true;
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, outcome: error.outcome, stack: error.stack }; throw error; }
  finally { await store.closeStoreWorkers({ timeoutMs: 15000 }).catch(error => { evidence.closeError = { code: error.code, message: error.message }; }); Module._load = originalLoad; evidence.completedAt = new Date().toISOString(); save(); console.log('Evidence:', evidencePath, root); }
  console.log('WORKER_MAINTENANCE_INDEPENDENT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
