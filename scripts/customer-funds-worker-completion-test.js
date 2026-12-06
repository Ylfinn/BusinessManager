'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { COMPLETION_TYPE, workerTestSuccess, waitForWorkerTestCompletion } = require('./fixtures/worker-test-completion.cjs');
const TEST_ID = 'customer-funds-worker-cancel';
class OwnedWorker extends EventEmitter {
  constructor() { super(); this.terminateCalls = 0; }
  terminate() { this.terminateCalls++; queueMicrotask(() => this.emit('exit', 1)); return Promise.resolve(1); }
}
const report = { kind: 'portable-worker-test-completion-regression', checks: [] };
const suiteWatchdog = setTimeout(() => {
  console.error('WORKER_COMPLETION_REGRESSION_INCOMPLETE: assertions did not finish');
  process.exitCode = 1;
}, 2000);
async function check(name, body) {
  await body();
  report.checks.push({ name, passed: true });
}
(async () => {
  await check('zero exit without assertion completion rejects', async () => {
    const worker = new OwnedWorker(), result = waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 1000 });
    worker.emit('exit', 0);
    await assert.rejects(result, { code: 'TEST_WORKER_COMPLETION_MISSING' });
    worker.emit('message', workerTestSuccess(TEST_ID));
    assert.equal(worker.terminateCalls, 0);
  });
  await check('typed success waits for a real zero exit', async () => {
    const worker = new OwnedWorker();
    let settled = false;
    const result = waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 1000 }).then(value => { settled = true; return value; });
    worker.emit('message', workerTestSuccess(TEST_ID));
    await Promise.resolve(); assert.equal(settled, false);
    worker.emit('exit', 0);
    assert.deepEqual(await result, { testId: TEST_ID, exitCode: 0, completion: workerTestSuccess(TEST_ID) });
    assert.equal(worker.terminateCalls, 0); assert.equal(worker.listenerCount('exit'), 0);
  });
  for (const [index, message] of [null, [], {}, { type: COMPLETION_TYPE, testId: TEST_ID, status: true },
    { type: 'unexpected-type', testId: TEST_ID, status: 'passed' }, workerTestSuccess('different-test'),
    { ...workerTestSuccess(TEST_ID), premature: true }, Object.assign(Object.create(workerTestSuccess(TEST_ID)), { a: 1, b: 2, c: 3 })].entries()) {
    await check('malformed success message ' + index + ' rejects and stops only the owned worker', async () => {
      const worker = new OwnedWorker(), unrelated = new OwnedWorker();
      const result = waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 1000 });
      worker.emit('message', message);
      await assert.rejects(result, { code: 'TEST_WORKER_COMPLETION_INVALID' });
      assert.equal(worker.terminateCalls, 1); assert.equal(unrelated.terminateCalls, 0);
      assert.equal(worker.listenerCount('exit'), 0);
    });
  }
  await check('duplicate success is rejected before exit', async () => {
    const worker = new OwnedWorker(), result = waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 1000 });
    worker.emit('message', workerTestSuccess(TEST_ID)); worker.emit('message', workerTestSuccess(TEST_ID));
    await assert.rejects(result, { code: 'TEST_WORKER_COMPLETION_INVALID' });
    assert.equal(worker.terminateCalls, 1);
  });
  for (const completion of [false, true]) await check('nonzero exit rejects with completion=' + completion, async () => {
    const worker = new OwnedWorker(), result = waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 1000 });
    if (completion) worker.emit('message', workerTestSuccess(TEST_ID));
    worker.emit('exit', 2);
    await assert.rejects(result, { code: 'TEST_WORKER_EXIT_FAILED' });
    assert.equal(worker.terminateCalls, 0);
  });
  await check('worker assertion or cancellation error retains its identity', async () => {
    const worker = new OwnedWorker(), reason = Object.assign(new Error('Original cancellation assertion failed'), { code: 'FUNDS_PREFLIGHT_CANCELLED' });
    const result = waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 1000 });
    worker.emit('error', reason);
    await assert.rejects(result, error => error === reason && error.code === 'FUNDS_PREFLIGHT_CANCELLED');
    assert.equal(worker.terminateCalls, 1);
  });
  for (const completion of [false, true]) await check('never-settling worker triggers the watchdog with completion=' + completion, async () => {
    const worker = new OwnedWorker(), unrelated = new OwnedWorker();
    const result = waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs: 15 });
    if (completion) worker.emit('message', workerTestSuccess(TEST_ID));
    await assert.rejects(result, { code: 'TEST_WORKER_WATCHDOG_TIMEOUT' });
    assert.equal(worker.terminateCalls, 1); assert.equal(unrelated.terminateCalls, 0);
    assert.equal(worker.listenerCount('exit'), 0);
  });
  await check('watchdog duration is bounded before attaching a worker', async () => {
    const worker = new OwnedWorker();
    for (const timeoutMs of [0, 30001]) assert.throws(() => waitForWorkerTestCompletion(worker, { testId: TEST_ID, timeoutMs }), TypeError);
    assert.equal(worker.listenerCount('exit'), 0); assert.equal(worker.terminateCalls, 0);
  });
  assert.equal(report.checks.length, 17);
  clearTimeout(suiteWatchdog);
  console.log(JSON.stringify(report));
  console.log('CUSTOMER_FUNDS_WORKER_COMPLETION_PASS');
})().catch(error => { clearTimeout(suiteWatchdog); console.error(error.stack); process.exitCode = 1; });

