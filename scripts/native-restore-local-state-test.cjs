'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const engine = process.argv.find(arg => arg.startsWith('--engine='))?.slice(9) || 'builtin';
if (engine === 'native' && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 90000 });
  process.exit(result.status ?? 1);
}
const helper = require('./store-source-fixture.cjs'), fixtures = require('./facade-worker-fixture.cjs');
const { hashPassword, verifyPassword } = require('../src/shared/mobile-order');
const record = { name: 'native-file-restore-local-state', engine, directory: helper.fixtureDirectory('local-state-restore'), gui: false, network: false, checks: [] };
const stability = helper.captureStability(['src/store.js', 'src/store/desktop-store.js', 'src/store/maintenance-worker.js', 'src/store/physical-restore.js', 'src/shared/mobile-order.js'],
  [__filename, path.join(__dirname, 'facade-worker-fixture.cjs')]);
let fixture, failure;
(async () => {
  try {
    fixture = await fixtures.createFixture({ engine, money2: true }); record.directory = fixture.directory;
    const f = fixture, codeA = 'BM-ABCDE-FGHJK-LMNPQ-RSTUV', codeB = 'BM-WXYZA-BCDEF-GHJKL-MNPQR', codeC = 'BM-STUVW-XYZAB-CDEFG-HJKLM';
    const config = f.runtime.configs.find(row => row.code === 'currency_code');
    await f.mutate('desktop-system-record-save', { ...config, entity: 'configs', value: 'USD' });
    const setup = await f.invoke('mutateCustomerCommissionInDatabase', 'desktop-commission-preset-apply', { mode: 'disabled', ...f.actor });
    await f.invoke('mutateCustomerCommissionInDatabase', 'desktop-commission-setup-confirm', { versionId: setup.versionId, confirmed: true, ...f.actor });
    await f.mutate('desktop-sales-rep-save', { name: 'Local state rep', baseSalary: '0', commissionRate: 0 });
    await f.mutate('desktop-customer-save', { name: 'Local state buyer', salesRep: 'Local state rep', returnBalance: '0', commissionBalance: '0' });
    const category = await f.mutate('desktop-goods-category-save', { name: 'Local state catalog' });
    const goods = await f.mutate('desktop-goods-save', { categoryId: category.id, name: 'Local state goods', size: '12', color: 'NATURE', originalPrice: '12.34', stock: 10 });
    const created = await f.invoke('mutateDesktopOrderCreateInDatabase', { customer: 'Local state buyer', salesRep: 'Local state rep', items: [{ goodsId: goods.id, quantity: 2 }], ...f.actor });
    await f.invoke('mutateOrderPaymentInDatabase', { orderNo: created.order.orderNo, cashAmount: '24.68', method: '现金', ...f.actor });
    const user = JSON.parse(f.rows('SELECT payload_json FROM app_user WHERE id=1')[0].payload_json);
    const state = () => f.rows('SELECT * FROM admin_recovery ORDER BY user_id');
    const books = () => f.books(['goods', 'goods_currency_price', 'sales_order', 'sales_order_item', 'order_payment', 'stock_history']);
    const counters = () => f.rows('SELECT counter_key,prefix,business_date,max_no FROM business_no_counter ORDER BY counter_key');
    await f.invoke('setupInitialAdminSecurityInDatabase', { user: { ...user, password: hashPassword('InitialLocal123'), mustChangePassword: false },
      settings: { ...f.runtime.settings, initialAdminSetupRequired: false, systemAdminRoleId: user.roleId }, securityQuestion: '您最难忘的一位老师姓名？',
      securityAnswerHash: hashPassword('local answer A'), recoveryCodeHash: hashPassword(codeA) });
    const backup = await f.invoke('createAutomaticDatabaseBackup', 'local-state-original', { force: true });
    const sourceBooks = books(), sourceCounters = counters();
    const restore = async (name, options = {}, source = backup.path) => {
      const before = state(), result = await f.invoke('restoreDatabaseFileFromBackup', source, { reason: name, ...options });
      assert(result.restored); assert.deepEqual(state(), before, name + ': all local fields must be preserved');
      assert.deepEqual(books(), sourceBooks, name + ': business money/stock/snapshots must restore exactly'); assert.deepEqual(counters(), sourceCounters);
      assert.equal(f.rows("SELECT value FROM app_meta WHERE key='maintenance_restore_commit_id'")[0].value, result.operationId);
      record.checks.push({ name, passed: true, localRows: before.length, localHash: helper.hash(JSON.stringify(before)), operationId: result.operationId });
      return result;
    };
    await f.invoke('regenerateAdminRecoveryCodeInDatabase', { userId: user.id, recoveryCodeHash: hashPassword(codeB) });
    const rejected = async expected => assert.rejects(f.invoke('recoverAdminPasswordInDatabase', { userId: user.id, method: 'recovery-code', credential: codeA,
      passwordHash: hashPassword('UnusedRejected123'), recoveryCodeHash: hashPassword(codeC) }), error => error.code === expected);
    await rejected('ADMIN_RECOVERY_INVALID');
    await restore('rotated-local-fields'); assert.equal(verifyPassword(codeA, state()[0].recovery_code_hash), false); assert(verifyPassword(codeB, state()[0].recovery_code_hash));
    await rejected('ADMIN_RECOVERY_INVALID'); record.checks.push({ name: 'obsolete local token remains rejected by the actual mutation API', passed: true });
    await f.invoke('recoverAdminPasswordInDatabase', { userId: user.id, method: 'recovery-code', credential: codeB, passwordHash: hashPassword('UpdatedLocal123'), recoveryCodeHash: hashPassword(codeC) });
    await restore('last-recovered-and-new-code-fields'); assert(verifyPassword(codeC, state()[0].recovery_code_hash)); assert(state()[0].last_recovered_at);
    for (let index = 0; index < 5; index++) await rejected(index === 4 ? 'ADMIN_RECOVERY_LOCKED' : 'ADMIN_RECOVERY_INVALID');
    await restore('attempt-counter-and-active-lock'); await rejected('ADMIN_RECOVERY_LOCKED');
    await f.invoke('clearAdminRecoveryRecordsInDatabase'); await restore('empty-local-state'); await rejected('ADMIN_RECOVERY_UNAVAILABLE');
    const beforeReject = state(); await assert.rejects(f.invoke('restoreDatabaseFileFromBackup', backup.path, { beforeReplace() { throw Object.assign(new Error('Private context revoked'), { code: 'SESSION_EXPIRED' }); } }), error => error.code === 'SESSION_EXPIRED');
    assert.deepEqual(state(), beforeReject); assert.deepEqual(books(), sourceBooks); record.checks.push({ name: 'rejected replacement preserves current local/business state', passed: true });
    await f.invoke('setupInitialAdminSecurityInDatabase', { user: { ...user, password: hashPassword('CurrentLocal123'), mustChangePassword: false },
      settings: { ...f.runtime.settings, initialAdminSetupRequired: false, systemAdminRoleId: user.roleId }, securityQuestion: '您最难忘的一位老师姓名？',
      securityAnswerHash: hashPassword('local answer B'), recoveryCodeHash: hashPassword(codeB) });
    // Fault functions are intentionally not transported into a maintenance
    // worker. Close the pool and exercise the actual physical module's seam.
    await f.store.closeStoreWorkers({ timeoutMs: 15000 });
    const NativeSqlite = engine === 'native' ? require('../src/store/sqlite-driver').getNativeDatabase() : require('../src/store/maintenance-sqlite').MaintenanceSqlite;
    const physicalRestore = require('../src/store/physical-restore').replaceDatabaseFromBackup;
    const direct = (fault, sourcePath = backup.path) => physicalRestore({ databasePath: f.file, sourcePath, NativeSqlite,
      validate(file) { const db = new NativeSqlite(file, { readonly: true, fileMustExist: true }); try { assert.equal(db.pragma('quick_check', { simple: true }), 'ok'); assert.deepEqual(db.pragma('foreign_key_check'), []); } finally { db.close(); } },
      prepareCandidate(db) { db.prepare("UPDATE app_meta SET value=? WHERE key='ledger_generation'").run(crypto.randomUUID()); }, fault });
    let reachedFault = false;
    const beforeFault = state(); await assert.rejects(direct(stage => { if (stage === 'after-candidate-install') { reachedFault = true; throw Object.assign(new Error('Private precommit interruption'), { code: 'TEST_BEFORE_COMMIT' }); } }), error => error.code === 'TEST_BEFORE_COMMIT');
    assert(reachedFault); assert.deepEqual(state(), beforeFault); assert.deepEqual(books(), sourceBooks);
    record.checks.push({ name: 'actual physical precommit interruption rolls back local fields and business state', passed: true });
    reachedFault = false;
    const committed = await direct(stage => { if (stage === 'after-database-commit') { reachedFault = true; throw Object.assign(new Error('Private committed response interruption'), { code: 'TEST_AFTER_COMMIT' }); } });
    assert(reachedFault); assert(committed.restored && committed.recoveredAfterCommit); assert.deepEqual(state(), beforeFault); assert.deepEqual(books(), sourceBooks);
    record.checks.push({ name: 'actual physical committed response interruption reconciles local fields and business state', passed: true });
    const olderSource = path.join(f.directory, 'source-without-local-table.sqlite');
    await require('../src/store/backup-native').copyDatabaseConsistent(backup.path, olderSource);
    const sourceDb = new NativeSqlite(olderSource); try { sourceDb.exec('DROP TABLE admin_recovery'); } finally { sourceDb.close(); }
    const beforeOlderSource = state(); assert((await direct(() => {}, olderSource)).restored);
    assert.deepEqual(state(), beforeOlderSource); assert.deepEqual(books(), sourceBooks);
    record.checks.push({ name: 'source without local table retains current local schema and fields', passed: true });
    const targetDb = new NativeSqlite(f.file); try { targetDb.exec('DROP TABLE admin_recovery'); } finally { targetDb.close(); }
    assert((await direct(() => {})).restored); assert.deepEqual(state(), []); assert.deepEqual(books(), sourceBooks);
    record.checks.push({ name: 'target without local table gains no credentials from the source', passed: true });
    record.assertionsCompleted = true;
  } catch (error) { failure = error; }
  finally { await helper.finalize(record, failure, () => fixture?.close(), stability); }
})().catch(error => helper.failEarly(error, 'local-state-restore'));
