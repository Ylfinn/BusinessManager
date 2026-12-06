'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { uniqueTestDir } = require('./test-paths');
const root = uniqueTestDir('store-worker-priority');
fs.mkdirSync(root, { recursive: true });
const repository = path.resolve(__dirname, '..');
let poolModule = require('../src/store/worker-pool');
if (process.env.BUSINESS_MANAGER_POOL_REVIEW_BASELINE) {
  const Module = require('node:module'), filename = path.join(repository, 'src/store/worker-pool.js');
  const loaded = new Module(filename, module);
  loaded.filename = filename; loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  loaded._compile(fs.readFileSync(process.env.BUSINESS_MANAGER_POOL_REVIEW_BASELINE, 'utf8'), filename);
  poolModule = loaded.exports;
}
const evidence = { startedAt: new Date().toISOString(), kind: 'deterministic-background-reader-barrier', root,
  poolSource: process.env.BUSINESS_MANAGER_POOL_REVIEW_BASELINE || path.join(repository, 'src/store/worker-pool.js') };
evidence.poolSha256 = crypto.createHash('sha256').update(fs.readFileSync(evidence.poolSource)).digest('hex');
const pool = poolModule.createStoreWorkerPool({ adapterModule: path.join(__dirname, 'fixtures/store-priority-adapter.cjs'),
  environment: { testDirectory: root }, requestTimeoutMs: 2000 });
(async () => {
  let background;
  try {
    await pool.start();
    let signalStarted;
    const started = new Promise(resolve => { signalStarted = resolve; });
    background = pool.call('createAutomaticDatabaseBackup', [{}], { workerId: 'reader:1', background: true,
      timeoutMs: 10000, onProgress: signalStarted });
    background.catch(() => {});
    await started;
    const reads = [1, 2, 3].map(id => pool.call('queryDatabaseList', [{ module: 'orders', id }]).then(
      value => ({ id, ok: true, value }), error => ({ id, ok: false, code: error.code })));
    evidence.results = await Promise.all(reads);
    evidence.backgroundStillHeld = !fs.existsSync(path.join(root, 'release-background'));
    assert(evidence.backgroundStillHeld, 'The background job must remain unfinished throughout the interactive requests');
    assert(evidence.results.every(result => result.ok), 'All interactive reads must complete while the background reader is held');
    assert.deepEqual(evidence.results.map(result => result.value.id), [1, 2, 3]);
    fs.writeFileSync(path.join(root, 'release-background'), 'released');
    await background;
    // Once the background job finishes, ordinary concurrent reads can use both readers.
    const normal = await Promise.all([pool.call('queryDatabaseList', [{ id: 4 }]), pool.call('queryDatabaseList', [{ id: 5 }])]);
    assert.equal(new Set(normal.map(value => value.threadId)).size, 2);
    evidence.passed = true;
    console.log('STORE_WORKER_PRIORITY_TEST_PASS');
  } catch (error) {
    evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; throw error;
  } finally {
    fs.writeFileSync(path.join(root, 'release-background'), 'released');
    await background?.catch(() => {});
    await pool.close({ timeoutMs: 10000, cancelReads: true });
    evidence.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
    console.log('Evidence:', path.join(root, 'evidence.json'));
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
