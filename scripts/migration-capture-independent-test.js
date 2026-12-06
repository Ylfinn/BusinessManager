'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto');
const native = process.argv.includes('--native'), compatibleV2 = process.argv.includes('--v2-compat');
if (native && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
const repository = path.resolve(__dirname, '..'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-migration-capture-review-'));
const dataRoot = path.join(root, 'data'), file = path.join(dataRoot, 'business-manager.sqlite');
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1'; process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = compatibleV2 ? '1' : '0'; process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
if (process.argv.includes('--builtin')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const environment = { dataRoot, appDataRoot: root, tempRoot: root, appPath: repository, isPackaged: false, version: 'independent-migration-capture',
  dataContract: require('../src/shared/update-data-contract').contractForMode('v2') };
require('../src/store/runtime-environment').initializeStoreEnvironment({ ...environment,
  dataContract: compatibleV2 ? require('../src/shared/update-data-contract').contractForMode('v2-compat') : environment.dataContract,
  role: 'writer', persistentConnections: false, allowMainThreadForTest: true });
const store = require('../src/store'), { DatabaseSync } = require('node:sqlite');
const { runStoreMaintenanceTask } = require('../src/store/maintenance-worker');
const directory = require('./test-evidence-path').validationPath('business'); fs.mkdirSync(directory, { recursive: true });
const evidencePath = path.join(directory, `migration-capture-${native ? 'native' : 'builtin'}-${compatibleV2 ? 'v2-compat-' : ''}${Date.now().toString(36)}.json`);
const sourceNames = ['src/store.js', 'src/store/maintenance-worker.js', 'src/store/rpc-protocol.js', 'src/store/runtime-environment.js'];
const hashes = () => Object.fromEntries(sourceNames.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, name))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), root, sourceAmountFormat: compatibleV2 ? 2 : 1, beforeHashes: hashes(), observations: [] };
function save() { evidence.afterHashes = hashes(); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n'); }
const capture = () => runStoreMaintenanceTask({ method: 'captureMoneyMigrationSource', args: [{ fileMode: true }], environment, context: { system: true } });
(async () => {
  try {
    // Force only this new isolated test ledger to V1. This avoids any legacy
    // directory discovery and never reads or replaces a user's ledger.
    await store.loadState(!compatibleV2); await store.closeStoreWorkerConnections();
    const baseline = await capture();
    assert.equal(baseline.backup.amountFormatVersion ?? baseline.backup.snapshot?.amountFormatVersion, compatibleV2 ? 2 : 1);
    evidence.observations.push({ stage: 'small-source-capture', fileBytes: fs.statSync(file).size,
      sourceBytes: baseline.sourceDatabaseBytes?.byteLength, fileBacked: Boolean(baseline.sourceDatabasePath) }); save();
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE independent_physical_padding(id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO independent_physical_padding VALUES(1,zeroblob(35651584)); PRAGMA wal_checkpoint(TRUNCATE)');
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok'); assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    } finally { db.close(); }
    const physicalBytes = fs.statSync(file).size; assert(physicalBytes > 32 * 1024 * 1024);
    let result, error;
    try { result = await capture(); } catch (failure) { error = { code: failure.code, message: failure.message, outcome: failure.outcome, status: failure.status }; }
    evidence.observations.push({ stage: 'source-over-rpc-byte-limit', physicalBytes, error, resultKind: result?.backup?.kind,
      sourceBytes: result?.sourceDatabaseBytes?.byteLength, fileBacked: Boolean(result?.sourceDatabasePath) }); save();
    assert(!error, 'A valid database larger than 32 MiB must not fail the controlled source-capture transport: ' + JSON.stringify(error));
    assert(result.sourceDatabasePath && !result.sourceDatabaseBytes, 'Large controlled source capture must return file references');
    evidence.passed = true;
  } catch (error) { evidence.passed = false; evidence.error = { code: error.code, message: error.message, stack: error.stack }; throw error; }
  finally { await store.closeStoreWorkerConnections(); evidence.completedAt = new Date().toISOString(); save(); console.log('Evidence:', evidencePath, root); }
  console.log('MIGRATION_CAPTURE_INDEPENDENT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
