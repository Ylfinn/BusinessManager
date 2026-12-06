'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStoreWorkerPool } = require('../src/store/worker-pool');
const { contractForMode } = require('../src/shared/update-data-contract');
const { DatabaseSync } = require('node:sqlite');
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
if (process.argv.includes('--builtin')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-real-worker-'));
const dataRoot = path.join(root, 'data');
const pool = createStoreWorkerPool({
  adapterModule: path.resolve(__dirname, '../src/store/worker-adapter.js'),
  environment: { dataRoot, dataContract: contractForMode('v2'), appPath: path.resolve(__dirname, '..'), isPackaged: false, version: 'test' },
  startupTimeoutMs: 60000, requestTimeoutMs: 10000
});
const options = { context: { system: true }, actorKey: 'isolated-test-system', expectedRevision: null };
const call = (method, ...args) => pool.call(method, args, options);
(async () => {
  try {
    await pool.start();
    assert.equal(pool.status().workers.filter(x => x.role === 'reader').length, 2);
    const initial = await call('queryRuntimeState');
    assert.equal(initial.__runtimeOnly, true);
    assert.equal(initial.settings.amountFormatVersion, 2);
    for (const key of ['orders','returns','customers','goods','stockHistory','inventoryMoves']) assert.deepEqual(initial[key], []);
    const empty = await call('queryDatabaseList', { module: 'orderMoney', page: 1, pageSize: 30 });
    assert.equal(empty.total, 0);
    const operationId = crypto.randomUUID();
    const args = ['desktop-goods-category-save', { name: 'Worker Category', actorUsername: 'Worker test', actorType: 'system' }];
    const first = await pool.request('mutateActionInDatabase', args, { ...options, operationId });
    assert.equal(first.committed, true);
    assert(first.result.id > 0);
    const replay = await pool.request('mutateActionInDatabase', args, { ...options, operationId });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, first.result);
    const categories = await call('queryDatabaseList', { module: 'goodsType', page: 1, pageSize: 30 });
    assert.equal(categories.rows.filter(x => x.name === 'Worker Category').length, 1);
    await assert.rejects(pool.request('mutateActionInDatabase', ['desktop-goods-category-save', { ...args[1], name: 'Different Category' }], { ...options, operationId }),
      error => error.code === 'DB_RPC_IDEMPOTENCY_CONFLICT');
    const before = await call('queryRuntimeIdentity');
    await assert.rejects(pool.request('mutateActionInDatabase', ['desktop-goods-category-save', { name: 'Forbidden' }], {
      ...options, context: { authority: { type: 'desktop', userId: 1, fingerprint: 'invalid' } }
    }), error => error.code === 'SESSION_EXPIRED');
    assert.deepEqual(await call('queryRuntimeIdentity'), before);
    const raw = new DatabaseSync(path.join(dataRoot, 'business-manager.sqlite'));
    try {
      assert.equal(raw.prepare('SELECT COUNT(*) n FROM local_mutation_receipt').get().n, 1);
      assert.equal(raw.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      raw.exec("CREATE TRIGGER fail_worker_category BEFORE INSERT ON goods_category WHEN NEW.name='Reject category' BEGIN SELECT RAISE(ABORT,'isolated-worker-reject'); END;");
    } finally { raw.close(); }
    await assert.rejects(call('mutateActionInDatabase', 'desktop-goods-category-save', { name: 'Reject category' }),
      error => /isolated-worker-reject/.test(error.message) && error.outcome === 'not-committed');
    assert.deepEqual(await call('queryRuntimeIdentity'), before);
    const counts = await call('queryRuntimeCounts', { scopeSalesReps: [] });
    for (const key of ['orders','returns','customers','sampleRecords','salesReps','financialAdjustments']) assert.equal(counts[key], 0);
    assert.deepEqual(await call('queryMobileLoginAccounts', { type: 'customer', query: 'w' }), []);
    await pool.close();
    const lease = require('../src/store/database-maintenance-lease').acquireDatabaseLease(path.join(dataRoot, 'business-manager.sqlite'), { exclusive: true });
    lease.close();
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ passed: true, builtin: process.argv.includes('--builtin'), root }, null, 2));
    console.log('STORE_WORKER_DATABASE_PASS', root);
  } finally { await pool.close().catch(() => {}); }
})().catch(error => { console.error(error.stack); console.error('Evidence:', root); process.exitCode = 1; });
