'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const { checkpointResult, checkpointNativeDatabase } = require('../src/store/shutdown-checkpoint');
const { runStoreMaintenanceTask } = require('../src/store/maintenance-worker');
const { contractForMode } = require('../src/shared/update-data-contract');
const Database = require('../src/store/sqlite-driver').getNativeDatabase(); assert(Database);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-shutdown-checkpoint-'));
const file = path.join(root, 'business-manager.sqlite'), repository = path.resolve(__dirname, '..');
const writer = new Database(file); writer.pragma('journal_mode=WAL'); writer.pragma('synchronous=FULL'); writer.pragma('wal_autocheckpoint=0');
writer.exec('CREATE TABLE committed_rows(id INTEGER PRIMARY KEY,amount INTEGER NOT NULL); INSERT INTO committed_rows VALUES(1,100);');
const evidence = { root, engine: process.argv.includes('--native') ? 'native' : 'builtin', cases: [] };
let reader;
(async () => {
  try {
    for (const row of [{ busy: 1, log: 2, checkpointed: 1 }, { busy: 0, log: 2, checkpointed: 1 }, { busy: 0, log: 2, checkpointed: 3 }, { busy: null, log: null, checkpointed: null }, {}]) {
      assert.equal(checkpointResult([row], { path: file, engine: 'test' }).ok, false, 'Missing or incomplete WAL evidence cannot pass');
    }
    assert(checkpointResult([{ busy: 0, log: -1, checkpointed: -1 }], { path: file, engine: 'test' }).ok, 'Non-WAL SQLite has no frames to checkpoint');
    const beforeSchema = writer.pragma('schema_version', { simple: true });
    reader = new Database(file, { readonly: true, fileMustExist: true }); reader.exec('BEGIN'); reader.prepare('SELECT * FROM committed_rows').all();
    writer.prepare('INSERT INTO committed_rows VALUES(?,?)').run(2, 200);
    let ticks = 0; const heartbeat = setInterval(() => ticks++, 10), startedAt = performance.now();
    const environment = { dataRoot: root, appDataRoot: root, tempRoot: root, appPath: repository, isPackaged: false, version: 'checkpoint-test', dataContract: contractForMode('v2') };
    let busy;
    try { busy = await runStoreMaintenanceTask({ method: 'checkpointDatabaseForShutdown', args: [], environment, timeoutMs: 15000 }); }
    finally { clearInterval(heartbeat); }
    assert.equal(busy.ok, false); assert.equal(busy.checkpoint.busy, 1); assert.equal(busy.integrityChecked, false); assert.deepEqual(busy.quickCheck, []);
    assert(ticks >= 20, 'The controller event loop remains responsive while the checkpoint worker waits for an external reader');
    assert.equal(writer.pragma('schema_version', { simple: true }), beforeSchema, 'Shutdown does not initialize or migrate the existing database');
    evidence.cases.push({ name: 'busy-worker-does-not-block-controller', heartbeatTicks: ticks, durationMs: performance.now() - startedAt, result: busy });
    reader.exec('ROLLBACK'); reader.close(); reader = null;
    const success = await runStoreMaintenanceTask({ method: 'checkpointDatabaseForShutdown', args: [], environment, timeoutMs: 15000 });
    assert(success.ok); assert.equal(success.checkpoint.busy, 0); assert.equal(success.checkpoint.log, 0); assert.equal(success.checkpoint.checkpointed, 0);
    assert.deepEqual(writer.prepare('SELECT amount FROM committed_rows ORDER BY id').all().map(row => row.amount), [100, 200]);
    assert.equal(writer.pragma('schema_version', { simple: true }), beforeSchema);

    const sql = [];
    function ObservedDatabase(databasePath, options) {
      const db = new Database(databasePath, options);
      return { pragma(statement) { sql.push(statement); return db.pragma(statement); }, prepare(statement) { sql.push(statement); return db.prepare(statement); }, close() { db.close(); } };
    }
    const direct = checkpointNativeDatabase(file, { Database: ObservedDatabase }); assert(direct.ok);
    assert.deepEqual(sql, ['busy_timeout=5000', 'synchronous=FULL', 'PRAGMA wal_checkpoint(TRUNCATE)'], 'Routine shutdown has no integrity scan, data load or schema setup');
    evidence.cases.push({ name: 'successful-minimal-checkpoint', result: success, sql });

    const mainSource = fs.readFileSync(path.join(repository, 'src/main.js'), 'utf8');
    const shutdown = mainSource.match(/async function shutdownApplication\([^]*?\n\}/); assert(shutdown);
    let clean = 0, failed = 0;
    const context = { diagnostics: { write() {} }, acceptingStateWrites: true, cancelAllAiRequests() {}, aiAttachments: { close() {} }, cloudDashboardCredentialWatchTimer: null,
      stopCloudDashboardRuntime: async () => {}, mobileServer: { async stop() {} }, stateWriteQueue: Promise.resolve(), checkpointDatabaseForShutdown: async () => busy,
      lifecycle: { async dispose() { return { clearedTimers: 0, completedCleanups: 0, errors: [] }; } },
      activeSessionMarker: {}, app: { getPath: () => root, getVersion: () => 'test' }, markSessionClean: () => { clean++; return {}; }, markSessionFailed: () => { failed++; return {}; } };
    vm.createContext(context); vm.runInContext(shutdown[0], context);
    await assert.rejects(context.shutdownApplication(), error => error.code === 'DATABASE_SHUTDOWN_CHECK_FAILED');
    assert.equal(clean, 0); assert.equal(failed, 1, 'The real shutdown controller records busy as failed, never clean');
    context.checkpointDatabaseForShutdown = async () => success;
    await context.shutdownApplication(); assert.equal(clean, 1);
    evidence.cases.push({ name: 'clean-marker-requires-complete-checkpoint', clean, failed });
    evidence.passed = true; console.log('SHUTDOWN_CHECKPOINT_PASS', JSON.stringify({ root, engine: evidence.engine, cases: evidence.cases.length }));
  } catch (error) { evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; console.error(error.stack); process.exitCode = 1; }
  finally { try { reader?.exec('ROLLBACK'); reader?.close(); } catch {} writer.close(); fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', path.join(root, 'evidence.json')); }
})();
