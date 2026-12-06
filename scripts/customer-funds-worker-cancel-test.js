'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict'), Module = require('node:module');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const { workerTestSuccess, waitForWorkerTestCompletion } = require('./fixtures/worker-test-completion.cjs');
const TEST_ID = 'customer-funds-worker-cancel';
if (isMainThread) {
  const worker = new Worker(__filename);
  waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 30000 })
    .catch(error => { console.error(error.stack); process.exitCode = 1; });
} else {
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-funds-worker-cancel-'));
const file = path.join(root, 'synthetic-safety-backup.sqlite');
const fd = fs.openSync(file, 'wx'); fs.ftruncateSync(fd, 16 * 1024 * 1024); fs.closeSync(fd);
const hash = require('../src/store/backup-native').hashFileStreaming;
let commits = 0;
const oldLoad = Module._load;
Module._load = function(name, parent, ...args) {
  if (name === '../store' && parent.filename.endsWith(path.join('store', 'worker-adapter.js'))) return {
    async executeStoreWorkerOperation(_request, run) { const result = await run(); commits++; return result; },
    async mutateCustomerFundsInDatabase(_action, _payload, options) { await hash(file, { signal: options.signal }); return { posted: true }; },
    async closeStoreWorkerConnections() {}
  };
  return oldLoad.call(this, name, parent, ...args);
};
(async () => {
  let adapter;
  try {
    adapter = await require('../src/store/worker-adapter').createStoreWorkerAdapter({ role: 'writer', environment: {
      dataRoot: path.join(root, 'data'), dataContract: require('../src/shared/update-data-contract').contractForMode('v2'),
      appPath: path.resolve(__dirname, '..'), isPackaged: false, version: 'cancel-unit' } });
    const controller = new AbortController(), reason = Object.assign(new Error('Synthetic user cancelled the opening preflight'), { code: 'FUNDS_PREFLIGHT_CANCELLED' });
    const request = { method: 'mutateCustomerFundsInDatabase', args: ['desktop-customer-funds-opening', {}, {}], signal: controller.signal,
      assertCurrent() { controller.signal.throwIfAborted(); } };
    const timer = setTimeout(() => controller.abort(reason), 1);
    try { await assert.rejects(adapter.execute(request), error => error === reason || error.code === 'ABORT_ERR' && error.cause === reason); }
    finally { clearTimeout(timer); }
    assert.equal(commits, 0, 'Cancellation while hashing the safety backup must never admit the opening commit');
    console.log('CUSTOMER_FUNDS_WORKER_CANCEL_PASS', root);
  } finally { await adapter?.close(); Module._load = oldLoad; }
})().then(() => parentPort.postMessage(workerTestSuccess(TEST_ID)))
  .catch(error => { console.error(error.stack); process.exitCode = 1; });
}
