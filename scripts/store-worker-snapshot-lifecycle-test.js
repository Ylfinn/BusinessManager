'use strict';
const resourceDiagnostics = {};
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
const { uniqueTestDir, finalizeTestResources } = require('./test-paths');
const repository = path.resolve(__dirname, '..'), root = uniqueTestDir('store-worker-snapshot-lifecycle'), dataRoot = path.join(root, 'data');
fs.mkdirSync(dataRoot, { recursive: true });
process.env.BUSINESS_MANAGER_USER_DATA = dataRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '1';
process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION = '1';
if (process.argv.includes('--builtin')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const config = path.join(root, 'release.json');
fs.writeFileSync(config, JSON.stringify({ dataContract: require('../src/shared/update-data-contract').contractForMode('v2') }));
process.env.BUSINESS_MANAGER_RELEASE_CONFIG = config;
const sources = ['src/store.js', 'src/store/desktop-store.js', 'src/store/worker-adapter.js', 'src/store/worker-pool.js', 'src/store/worker-runtime.js', 'src/store/report-snapshot-work.js'];
const hashes = () => Object.fromEntries(sources.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, file))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), root, beforeHashes: hashes(), kind: 'author-real-facade-snapshot-lifecycle', observations: [] };
let valid = true, revokeAfterDelivery = false;
const sessionGeneration = 'snapshot-lifecycle-session';
const app = { isPackaged: false, getVersion: () => 'snapshot-test', getAppPath: () => repository,
  getPath: name => name === 'userData' ? dataRoot : root };
const originalLoad = Module._load;
Module._load = function(name, parent, ...args) {
  if (name === 'electron') return { app };
  const loaded = originalLoad.call(this, name, parent, ...args);
  if (name === './worker-pool' && parent?.filename === path.join(repository, 'src/store/desktop-store.js')) return { ...loaded,
    createStoreWorkerPool(options) {
      const pool = loaded.createStoreWorkerPool({ ...options, adapterModule: path.join(__dirname, 'fixtures/store-snapshot-fault-adapter.cjs'),
        environment: { ...options.environment, snapshotTestDirectory: root } });
      const request = pool.request.bind(pool);
      pool.request = async (method, args, options) => {
        const response = await request(method, args, options);
        if (method === 'createReportReadSnapshot' && revokeAfterDelivery) { revokeAfterDelivery = false; valid = false; }
        return response;
      };
      return pool;
    }
  };
  return loaded;
};
const store = require('../src/store/desktop-store');
const context = () => ({ system: true, actorKey: 'snapshot-lifecycle', sessionGeneration,
  assertCurrent() { if (!valid) throw Object.assign(new Error('Snapshot test session expired'), { code: 'SESSION_EXPIRED' }); } });
const invoke = (name, ...args) => store.withStoreRequestContext(context(), () => store[name](...args));
const snapshotDirectories = () => fs.existsSync(path.join(dataRoot, '.report-snapshots')) ? fs.readdirSync(path.join(dataRoot, '.report-snapshots')) : [];
async function waitForFile(file) {
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error('Snapshot test barrier was not reached: ' + file);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function cancelCreatedSnapshot(mode) {
  valid = true;
  for (const name of ['snapshot-created.json', 'release-snapshot']) {
    const file = path.join(root, name); if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  fs.writeFileSync(path.join(root, 'snapshot-fault.json'), JSON.stringify({ mode }));
  const pending = invoke('createReportReadSnapshot');
  const rejected = assert.rejects(pending, error => ['DB_RPC_CANCELLED', 'SESSION_EXPIRED'].includes(error.code));
  await waitForFile(path.join(root, 'snapshot-created.json'));
  const marker = JSON.parse(fs.readFileSync(path.join(root, 'snapshot-created.json'), 'utf8'));
  assert(fs.existsSync(path.join(marker.workDirectory, 'report.sqlite')), 'The real SQLite snapshot must exist before cancellation');
  valid = false; store.invalidateStoreRequests(sessionGeneration);
  if (mode !== 'block-after-snapshot') fs.writeFileSync(path.join(root, 'release-snapshot'), 'released');
  await rejected;
  assert(!fs.existsSync(marker.workDirectory), 'An undelivered snapshot must release its private directory');
  assert.equal(store.storeWorkerStatus().state, 'running');
  evidence.observations.push({ stage: mode, marker, poolState: store.storeWorkerStatus().state });
  valid = true;
}

(async () => {
  let primaryError, primaryFailed = false;
  try {
    await store.startStoreWorkers();
    for (let count = 0; count < 5; count++) await cancelCreatedSnapshot('hold-after-snapshot');
    assert.deepEqual(snapshotDirectories(), [], 'Repeated cancellation cannot consume the four-handle limit');
    revokeAfterDelivery = true;
    await assert.rejects(invoke('createReportReadSnapshot'), { code: 'SESSION_EXPIRED' });
    assert.deepEqual(snapshotDirectories(), [], 'A result rejected by the final main-process guard must be disposed');
    evidence.observations.push({ stage: 'authority-revoked-after-successful-pool-response' });
    valid = true;
    const snapshot = await invoke('createReportReadSnapshot', { workDirectory: path.join(root, 'renderer-supplied-path') });
    assert(!fs.existsSync(path.join(root, 'renderer-supplied-path')), 'The facade must overwrite a caller-supplied directory');
    await invoke('mutateActionInDatabase', 'desktop-goods-category-save', { name: 'After snapshot', actor: 'admin', actorUsername: 'admin', actorId: 1 });
    const frozen = await snapshot.query('list', { module: 'goodsType', page: 1, pageSize: 10 });
    assert.equal(frozen.rows.length, 0, 'A valid frozen snapshot survives ordinary business revision increases');
    valid = false;
    await snapshot.dispose(); await snapshot.dispose();
    assert.deepEqual(snapshotDirectories(), [], 'The original owner can dispose after logout, idempotently');
    evidence.observations.push({ stage: 'frozen-snapshot-revision-and-logout-disposal' });
    valid = true;
    const retained = await invoke('createReportReadSnapshot');
    await cancelCreatedSnapshot('block-after-snapshot');
    assert.equal(snapshotDirectories().length, 1, 'A delivered snapshot remains owned by its caller after worker replacement');
    await retained.dispose();
    assert.deepEqual(snapshotDirectories(), [], 'The old owner can reclaim a snapshot whose worker was terminated');
    const work = require('../src/store/report-snapshot-work');
    assert.throws(() => work.resolveReportSnapshotDirectory(dataRoot, path.join(root, 'outside')));
    assert.throws(() => work.resolveReportSnapshotDirectory(dataRoot, '.report-snapshots/relative'));
    const protectedDirectory = work.createReportSnapshotDirectory(dataRoot);
    fs.writeFileSync(path.join(protectedDirectory, 'unknown-evidence.txt'), 'preserve');
    assert.throws(() => work.disposeReportSnapshotDirectory(dataRoot, protectedDirectory));
    assert.equal(fs.readFileSync(path.join(protectedDirectory, 'unknown-evidence.txt'), 'utf8'), 'preserve');
    const linkedDirectory = path.join(dataRoot, '.report-snapshots', crypto.randomUUID());
    fs.symlinkSync(protectedDirectory, linkedDirectory, 'junction');
    assert.throws(() => work.resolveReportSnapshotDirectory(dataRoot, linkedDirectory));
    evidence.observations.push({ stage: 'directory-boundary-and-link-rejection', protectedDirectory, linkedDirectory });
    evidence.passed = true;
  } catch (error) {
    primaryError = error; primaryFailed = true;
    evidence.passed = false; evidence.error = { code: error?.code, message: error?.message || String(error), stack: error?.stack }; throw error;
  } finally {
    await finalizeTestResources({ diagnostics: resourceDiagnostics, error: primaryError, failed: primaryFailed, evidence,
      close: [() => store.closeStoreWorkers({ timeoutMs: 15000, cancelReads: true }), () => { Module._load = originalLoad; }],
      saveEvidence: () => {
        evidence.afterHashes = hashes(); evidence.completedAt = new Date().toISOString();
        fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
        console.log('Evidence:', path.join(root, 'evidence.json'));
      }
    });
  }
  console.log('STORE_WORKER_SNAPSHOT_LIFECYCLE_TEST_PASS');
})().catch(error => {
  console.error(error?.stack || error);
  for (const closeError of resourceDiagnostics.closeErrors || error?.closeErrors || []) console.error(closeError?.stack || closeError);
  for (const evidenceError of resourceDiagnostics.evidenceErrors || error?.evidenceErrors || []) console.error(evidenceError?.stack || evidenceError);
  process.exitCode = 1;
});
