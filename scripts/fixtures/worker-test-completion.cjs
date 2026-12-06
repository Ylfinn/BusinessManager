'use strict';

// Test-only parent gate: success means a typed assertion-completion message followed by exit(0).
const COMPLETION_TYPE = 'business-manager-worker-test-completion';
function workerTestSuccess(testId) {
  if (typeof testId !== 'string' || !testId) throw new TypeError('A worker test id is required');
  return { type: COMPLETION_TYPE, testId, status: 'passed' };
}
function failure(code, message) { return Object.assign(new Error(message), { code }); }
function waitForWorkerTestCompletion(worker, options = {}) {
  const { testId, timeoutMs = 30000 } = options;
  if (typeof testId !== 'string' || !testId) throw new TypeError('A worker test id is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30000) throw new TypeError('A worker watchdog between 1ms and 30000ms is required');
  return new Promise((resolve, reject) => {
    let settled = false, exited = false, completion = null, terminationRequested = false;
    const timer = setTimeout(() => finish(failure('TEST_WORKER_WATCHDOG_TIMEOUT',
      testId + ' did not complete and exit within ' + timeoutMs + 'ms')), timeoutMs);
    // Keep this timer referenced: an unresolved Promise cannot keep the parent process alive.
    function cleanup(all) {
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      if (all) { worker.removeListener('error', onError); worker.removeListener('exit', onExit); }
    }
    function terminateOwned(error) {
      if (exited || terminationRequested) return;
      terminationRequested = true;
      try {
        Promise.resolve(worker.terminate()).then(() => cleanup(true), terminationError => { error.terminationError = terminationError; });
      } catch (terminationError) { error.terminationError = terminationError; }
    }
    function finish(error, result) {
      if (settled) return;
      settled = true;
      cleanup(exited);
      if (error) { reject(error); terminateOwned(error); }
      else resolve(result);
    }
    function onMessage(message) {
      if (settled) return;
      const valid = message !== null && typeof message === 'object' && !Array.isArray(message)
        && Object.keys(message).length === 3 && ['type', 'testId', 'status'].every(key => Object.hasOwn(message, key))
        && message.type === COMPLETION_TYPE
        && message.testId === testId && message.status === 'passed';
      if (!valid || completion) {
        finish(failure('TEST_WORKER_COMPLETION_INVALID', testId + ' sent a malformed or duplicate completion message'));
        return;
      }
      completion = message;
    }
    function onError(error) { if (!settled) finish(error); }
    function onExit(code) {
      exited = true;
      if (settled) { cleanup(true); return; }
      if (code !== 0) finish(failure('TEST_WORKER_EXIT_FAILED', testId + ' worker exited with code ' + code));
      else if (!completion) finish(failure('TEST_WORKER_COMPLETION_MISSING', testId + ' worker exited without completing its assertions'));
      else finish(null, { testId, exitCode: code, completion });
    }
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  });
}
module.exports = { COMPLETION_TYPE, workerTestSuccess, waitForWorkerTestCompletion };

