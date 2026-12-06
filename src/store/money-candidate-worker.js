'use strict';
const { parentPort, workerData } = require('node:worker_threads');
if(workerData.environment)require('./runtime-environment').initializeStoreEnvironment(workerData.environment);
const controller = new AbortController();
const cancellation = workerData.cancellation ? new Int32Array(workerData.cancellation) : null;
const canceled = () => {
  if (cancellation && Atomics.load(cancellation, 0) && !controller.signal.aborted) controller.abort(Object.assign(new Error('迁移任务已取消。'), { code:'ABORT_ERR', name:'AbortError' }));
  AbortSignal.prototype.throwIfAborted.call(controller.signal);
};
// Synchronous SQLite loops see the shared flag at progress/check boundaries;
// stream pipelines retain a real AbortSignal and receive ordinary abort events.
Object.defineProperty(controller.signal, 'throwIfAborted', { value:canceled });
parentPort.on('message', message => { if (message?.type === 'cancel' && !controller.signal.aborted) controller.abort(Object.assign(new Error('迁移任务已取消。'), { code:'ABORT_ERR', name:'AbortError' })); });
let lastProgress = 0, lastPhase = '';
const options = { ...workerData.options, signal:controller.signal, onProgress(progress) {
  canceled();
  const now = Date.now();
  if (now - lastProgress >= 100 || progress.phase !== lastPhase) {
    lastProgress = now; lastPhase = progress.phase; parentPort.postMessage({ type:'progress', progress });
  }
} };
if (options.sourceDatabaseBytes !== undefined && !Buffer.isBuffer(options.sourceDatabaseBytes)) options.sourceDatabaseBytes = Buffer.from(options.sourceDatabaseBytes.buffer, options.sourceDatabaseBytes.byteOffset, options.sourceDatabaseBytes.byteLength);
async function run() {
  canceled();
  switch (workerData.operation) {
    case 'create-file-source': return require('./money-migration-task-files').createFileSource(workerData.source, options);
    case 'prepare-file-candidate': return require('./money-migration-task-files').prepareFileCandidate(workerData.source, options);
    case 'verify-task-files': return require('./money-migration-task-files').verifyTaskFiles(workerData.source, options);
    case 'update-file-review': return require('./money-migration-task-files').updateFileReview(workerData.source, options);
    default: return require('./money-candidate').prepareMoneyCandidate(workerData.source, options);
  }
}
run().then(result => { canceled(); parentPort.postMessage({ type:'result', ok:true, result }); })
  .catch(error => parentPort.postMessage({ type:'result', ok:false, error:{ code:error.code, name:error.name, message:error.message, stack:error.stack } }))
  .finally(() => parentPort.close());
