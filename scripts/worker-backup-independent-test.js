'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto'), Module = require('node:module');
const native = process.argv.includes('--native'), large = process.argv.includes('--large-only');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
const repository = path.resolve(__dirname, '..'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-worker-backup-review-'));
const dataRoot = path.join(root, 'data'); fs.mkdirSync(dataRoot);
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1'; process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1'; process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
if (process.argv.includes('--builtin')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const releaseConfig = path.join(root, 'release.json');
fs.writeFileSync(releaseConfig, JSON.stringify({ dataContract: require('../src/shared/update-data-contract').contractForMode('v2') })); process.env.BUSINESS_MANAGER_RELEASE_CONFIG = releaseConfig;
const { DatabaseSync } = require('node:sqlite');
const directory = require('./test-evidence-path').validationPath('business'); fs.mkdirSync(directory, { recursive: true });
const evidencePath = path.join(directory, `worker-backup-${native ? 'native' : 'builtin'}-${large ? 'large-' : ''}${Date.now().toString(36)}.json`);
const sourceNames = ['src/store.js', 'src/store/desktop-store.js', 'src/store/worker-adapter.js', 'src/store/worker-pool.js', 'src/store/worker-runtime.js',
  'src/store/backup-file-crypto.js', 'src/store/automatic-backup-state.js', 'src/store/backup-native.js', 'src/store/backup-stream.js', 'src/store/backup-verify.js', 'src/store/backup-parser.js'];
const hashes = () => Object.fromEntries(sourceNames.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, name))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), root, large, beforeHashes: hashes(), observations: [], findings: [] };
const originalLoad = Module._load, pools = [];
Module._load = function(name, parent, ...args) {
  if (name === 'electron') return { app: { isPackaged: false, getVersion: () => '0.0.0-independent', getAppPath: () => repository,
    getPath: key => key === 'userData' ? dataRoot : key === 'appData' || key === 'temp' ? root : os.homedir() } };
  const loaded = originalLoad.call(this, name, parent, ...args);
  if (name === './worker-pool' && parent?.filename === path.join(repository, 'src/store/desktop-store.js')) return { ...loaded, createStoreWorkerPool(options) {
    const pool = loaded.createStoreWorkerPool({ ...options, adapterModule: path.join(__dirname, 'fixtures/independent-backup-fault-adapter.cjs'),
      environment: { ...options.environment, reviewControlDirectory: root } }); pools.push(pool); return pool;
  } };
  return loaded;
};
const store = require('../src/store/desktop-store');
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
let valid = true;
const context = () => ({ system: true, actorKey: 'independent-backup', sessionGeneration: 'independent-backup-session',
  assertCurrent() { if (!valid) throw Object.assign(Error('Independent revoked backup session'), { code: 'SESSION_EXPIRED', status: 401 }); } });
const call = (method, ...args) => { evidence.lastRequest = { method }; return store.withStoreRequestContext(context(), () => store[method](...args)); };
const file = path.join(dataRoot, 'business-manager.sqlite'), workParent = path.join(dataRoot, '.backup-work');
const work = () => fs.existsSync(workParent) ? fs.readdirSync(workParent).sort() : [];
function sql(sqlText, parameters = [], target = file) {
  const db = new DatabaseSync(target, { readOnly: true });
  try { return db.prepare(sqlText).all(...parameters).map(row => ({ ...row })); } finally { db.close(); }
}
const financial = () => ({ cash: sql('SELECT COALESCE(SUM(cash_amount),0) AS value FROM order_payment')[0].value,
  receipts: sql('SELECT COUNT(*) AS value FROM local_mutation_receipt')[0].value, revision: sql("SELECT value FROM app_meta WHERE key='mutation_revision'")[0].value });
function fileHash(file) { const hash = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), chunk = Buffer.alloc(1024 * 1024); try { let size; while ((size = fs.readSync(fd, chunk, 0, chunk.length, null))) hash.update(chunk.subarray(0, size)); } finally { fs.closeSync(fd); } return hash.digest('hex'); }
function save() { evidence.afterHashes = hashes(); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
const controlPath = path.join(root, 'backup-fault.json'), markerPath = path.join(root, 'backup-fault-marker.json');
function fault(mode, method = 'queryBusinessBackupFile') { if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath); fs.writeFileSync(controlPath, JSON.stringify({ mode, method })); }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  try {
    store.configureDesktopStore({ onRuntimeState() {} }); await store.startStoreWorkers();
    const state = await call('queryRuntimeState');
    await call('mutateActionInDatabase', 'desktop-system-record-save', { ...state.configs.find(row => row.code === 'currency_code'), entity: 'configs', value: 'USD', ...actor });
    const setup = await call('mutateCustomerCommissionInDatabase', 'desktop-commission-preset-apply', { mode: 'disabled', ...actor });
    await call('mutateCustomerCommissionInDatabase', 'desktop-commission-setup-confirm', { versionId: setup.versionId, confirmed: true, ...actor });
    await call('mutateActionInDatabase', 'desktop-sales-rep-save', { name: 'Backup Rep', baseSalary: '0', commissionRate: 0, ...actor });
    await call('mutateActionInDatabase', 'desktop-customer-save', { name: 'Backup Buyer', salesRep: 'Backup Rep', ...actor });
    if (large) {
      const seed = new DatabaseSync(file), padding = 'x'.repeat(256 * 1024);
      try { seed.exec('BEGIN'); const insert = seed.prepare('INSERT INTO audit_log(id,created_at,actor,action,payload_json) VALUES(?,?,?,?,?)');
        for (let index = 0; index < 70; index++) { const row = { id: 900000 + index, time: new Date().toISOString(), actor: 'review', action: 'Large backup fixture', detail: padding }; insert.run(row.id, row.time, row.actor, row.action, JSON.stringify(row)); }
        seed.exec('COMMIT'); } finally { seed.close(); }
    }
    const before = financial(), progress = [];
    const backup = await call('queryBusinessBackupFile', { onProgress: value => progress.push({ phase: value.phase, bytes: value.bytes, rows: value.rows }) });
    assert.equal(backup.kind, 'business-backup-file'); assert.equal(fileHash(backup.path), backup.fileSha256);
    assert.equal(fileHash(backup.sourceDatabasePath), backup.sourceDatabaseHash);
    assert.equal(sql('SELECT COUNT(*) AS value FROM customer', [], backup.sourceDatabasePath)[0].value, 1);
    assert(Buffer.byteLength(JSON.stringify(backup)) < 65536, 'Only a small file descriptor may cross RPC');
    if (large) assert(backup.fileBytes > 32 * 1024 * 1024, 'The backup must exceed the ordinary RPC byte limit');
    assert.deepEqual(financial(), before);
    evidence.observations.push({ stage: 'verified-file-backed-export', fileBytes: backup.fileBytes, responseBytes: Buffer.byteLength(JSON.stringify(backup)), progress,
      workFiles: fs.readdirSync(backup.workDirectory), sourceDatabaseHash: backup.sourceDatabaseHash }); save();
    store.disposeBusinessBackupWork(backup); assert.deepEqual(work(), []);
    const automaticProgress = [];
    const automatic = await call('createAutomaticDatabaseBackup', 'independent-review', { force: true, onProgress: value => automaticProgress.push(value) });
    const copyStart = automaticProgress.find(value => value.phase === 'copying-database' && value.phaseStarted === true);
    const copyEnd = automaticProgress.find(value => value.phase === 'copying-database' && value.phaseComplete === true && value.remainingPages === 0);
    assert(copyStart && copyEnd && Number.isFinite(copyStart.producerAt) && Number.isFinite(copyEnd.producerAt)
      && copyEnd.producerAt > copyStart.producerAt, 'Actual disk backup must deliver both native producer boundaries');
    assert.equal(automatic.verified, true); assert.equal(sql('PRAGMA quick_check', [], automatic.path)[0].quick_check, 'ok');
    const status = store.queryAutomaticBackupStatus(); assert.equal(status.status, 'completed'); assert.equal(status.lastSuccessful.fileSha256, fileHash(automatic.path));
    const skipped = await call('createAutomaticDatabaseBackup', 'independent-repeat'); assert.equal(skipped.skipped, true); assert.equal(skipped.path, automatic.path);
    assert.deepEqual(financial(), before);
    evidence.observations.push({ stage: 'automatic-backup-status-and-repeat', automatic, status, skipped, automaticProgress }); save();
    if (!large) {
      const automaticDirectory = path.join(dataRoot, 'backups', 'automatic');
      const automaticFiles = () => fs.readdirSync(automaticDirectory).filter(name => name.endsWith('.sqlite')).sort();
      const beforeAutomaticCancel = automaticFiles();
      fault('delay-after-consistent-copy', 'createAutomaticDatabaseBackup');
      const copying = call('createAutomaticDatabaseBackup', 'cancel-independent', { force: true }); copying.catch(() => {});
      for (let attempt = 0; !fs.existsSync(markerPath) && attempt < 4000; attempt++) await pause(5);
      assert(fs.existsSync(markerPath)); valid = false; store.invalidateStoreRequests('independent-backup-session');
      await assert.rejects(copying); await pools.at(-1).drain(); valid = true;
      assert.deepEqual(automaticFiles(), beforeAutomaticCancel);
      const leftoverAutomatic = fs.readdirSync(automaticDirectory).filter(name => name.endsWith('.tmp'));
      const cancelledStatus = store.queryAutomaticBackupStatus();
      let followUpReadError; try { await call('queryRuntimeState'); } catch (error) { followUpReadError = { code: error.code, message: error.message, outcome: error.outcome }; }
      assert.deepEqual(cancelledStatus.lastSuccessful, status.lastSuccessful);
      evidence.observations.push({ stage: 'automatic-cancellation-before-publication', status: cancelledStatus, leftoverAutomatic, followUpReadError, workerStatus: store.storeWorkerStatus() }); save();
      if (leftoverAutomatic.length || cancelledStatus.status === 'running') evidence.findings.push({ id: 'terminated-automatic-backup-work-and-running-status-left-behind', leftoverAutomatic, status: cancelledStatus.status });
      if (followUpReadError) evidence.findings.push({ id: 'cancelled-read-leaves-failed-facade', error: followUpReadError });
      if (followUpReadError) { await store.closeStoreWorkers(); await store.startStoreWorkers(); }
      fault('automatic-low-space', 'createAutomaticDatabaseBackup');
      await assert.rejects(call('createAutomaticDatabaseBackup', 'space-independent', { force: true }), error => error.code === 'BACKUP_DISK_SPACE_LOW');
      assert.deepEqual(automaticFiles(), beforeAutomaticCancel); assert.equal(store.queryAutomaticBackupStatus().errorCode, 'BACKUP_DISK_SPACE_LOW');
      fault('automatic-status-failure', 'createAutomaticDatabaseBackup');
      const metadataFailure = await call('createAutomaticDatabaseBackup', 'metadata-independent', { force: true });
      assert.equal(metadataFailure.verified, true); assert(metadataFailure.warnings.some(value => value.includes('Independent backup status metadata write failure')));
      assert.equal(sql('PRAGMA quick_check', [], metadataFailure.path)[0].quick_check, 'ok');
      evidence.observations.push({ stage: 'automatic-low-space-and-status-write-failure', metadataFailure }); save();
      const destination = path.join(root, 'published.json'); fault('reject-work-cleanup'); let result, error;
      try { result = await call('queryBusinessBackupFile', { destinationPath: destination }); } catch (failure) { error = { code: failure.code, message: failure.message, outcome: failure.outcome }; }
      const published = fs.existsSync(destination), retained = work();
      evidence.observations.push({ stage: 'post-publication-work-cleanup-failure', result, error, published, retained, destinationHash: published ? fileHash(destination) : null }); save();
      if (published && !result) evidence.findings.push({ id: 'published-backup-cleanup-overrides-result', error });
      for (const name of retained) store.disposeBusinessBackupWork({ workDirectory: path.join(workParent, name) });
      fault('delay-after-result'); const pending = call('queryBusinessBackupFile', {}); pending.catch(() => {});
      for (let attempt = 0; !fs.existsSync(markerPath) && attempt < 4000; attempt++) await pause(5);
      assert(fs.existsSync(markerPath), 'The real backup must complete before injecting lost reply');
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      valid = false; store.invalidateStoreRequests('independent-backup-session');
      await assert.rejects(pending); await pools.at(-1).drain();
      const afterDrain = work(); await store.closeStoreWorkers(); const afterClose = work();
      evidence.observations.push({ stage: 'completed-work-cancelled-before-reply', marker, afterDrain, afterClose }); save();
      if (afterClose.length) evidence.findings.push({ id: 'undelivered-backup-work-directory-leak', afterDrain, afterClose });
    }
    evidence.passed = evidence.findings.length === 0;
    assert.equal(evidence.findings.length, 0, 'Independent backup lifecycle findings: ' + evidence.findings.map(row => row.id).join(', '));
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally { await store.closeStoreWorkers({ timeoutMs: 15000 }).catch(error => { evidence.closeError = { code: error.code, message: error.message }; }); Module._load = originalLoad; evidence.completedAt = new Date().toISOString(); save(); console.log('Evidence:', evidencePath, root); }
  console.log('WORKER_BACKUP_INDEPENDENT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
