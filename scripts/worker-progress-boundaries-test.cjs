'use strict';
// Actual RPC worker delivery, using an isolated adapter with no business DB.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto');
const identity = { generation: 'progress-boundary-test', revision: 0 };
const epoch = () => performance.timeOrigin + performance.now();
async function createStoreWorkerAdapter() {
  return { initialize: async () => identity, identity: async () => identity, close: async () => {},
    async execute(request) {
      const events = [], start = performance.now();
      const emit = value => { const event = { ...value, producerAt: epoch() }; events.push(event); request.reportProgress(event); };
      emit({ phase: 'queued' });
      emit({ phase: 'copying-database', totalPages: 1000, remainingPages: 1000, phaseStarted: true });
      for (let remainingPages = 999; remainingPages >= 900; remainingPages--) emit({ phase: 'copying-database', totalPages: 1000, remainingPages });
      emit({ phase: 'copying-database', totalPages: 1000, remainingPages: 0, phaseComplete: true });
      emit({ phase: 'copying-database', totalPages: 1000, remainingPages: 500 });
      return { result: { events, emissionSpanMs: performance.now() - start }, identity, committed: false };
    }
  };
}
module.exports = { createStoreWorkerAdapter };
if (require.main === module) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-worker-progress-'));
  const source = path.resolve(__dirname, '../src/store/worker-runtime.js');
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const report = { kind: 'actual-worker-progress-contract', root, gui: false, businessDatabase: false, sourceBefore: hash(), checks: [] };
  let pool;
  (async () => {
    try {
      pool = require('../src/store/worker-pool').createStoreWorkerPool({ adapterModule: __filename, environment: {}, requestTimeoutMs: 5000 });
      await pool.start();
      const progress = [];
      const result = await pool.call('queryDatabaseStats', [{}], { context: { system: true }, actorKey: 'progress-test',
        onProgress: value => progress.push(value) });
      assert(result.emissionSpanMs < 100, 'The synchronous burst must exercise the 100ms throttle window');
      assert.equal(progress.length, 3, 'Queued, actual copy start and copy completion must survive one throttle window');
      assert.deepEqual(progress.map(value => value.phase), ['queued', 'copying-database', 'copying-database']);
      assert.equal(progress[1].phaseStarted, true); assert.equal(progress[2].phaseComplete, true); assert.equal(progress[2].remainingPages, 0);
      assert.deepEqual(progress[1], result.events[1]); assert.deepEqual(progress[2], result.events.at(-2));
      assert(progress[1].producerAt < progress[2].producerAt);
      report.checks.push('real worker preserves both producer boundaries and their epochs within 100ms');
      report.checks.push('one hundred intermediate page updates remain throttled');
      report.emissionSpanMs = result.emissionSpanMs; report.progress = progress;
      await pool.close(); pool = null; report.passed = true;
    } catch (error) { report.passed = false; report.error = { message: error.message, stack: error.stack }; process.exitCode = 1; }
    finally {
      try { await pool?.close(); } catch (error) { report.passed = false; report.closeError = error.message; process.exitCode = 1; }
      report.sourceAfter = hash(); assert.equal(report.sourceAfter, report.sourceBefore);
      fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
      console.log(JSON.stringify({ ...report, result: path.join(root, 'result.json') }));
    }
  })().catch(error => { console.error(error.stack); process.exitCode = 1; });
}
