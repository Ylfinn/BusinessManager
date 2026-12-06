'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { methodKind, validateData, rpcError, serializeError, deserializeError } = require('./rpc-protocol');

function runStoreMaintenanceTask({ method, args, environment, context = { system: true }, operation = null,
  assertCurrent = () => {}, beforeReplace = () => {}, onProgress = () => {}, timeoutMs = 4 * 60 * 60 * 1000 }) {
  if (methodKind(method) !== 'exclusive') throw rpcError('DB_RPC_METHOD_FORBIDDEN', '此操作不属于受控数据库维护。');
  validateData({ method, args, environment, context, operation });
  const cancellation = new SharedArrayBuffer(4), view = new Int32Array(cancellation);
  const worker = new Worker(__filename, { workerData: { method, args, environment, context, operation, cancellation },
    resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32 } });
  return new Promise((resolve, reject) => {
    let committing = false, checking = false, result, failure, settled = false, timedOut = false;
    const cancel = error => { failure ||= error; Atomics.store(view, 0, 1); Atomics.notify(view, 0); };
    const timer = setInterval(async () => {
      if (checking || committing) return;
      checking = true;
      try { await assertCurrent(); } catch (error) { cancel(error); }
      finally { checking = false; }
    }, 50);
    const deadline = setTimeout(() => { timedOut = true; cancel(rpcError('DB_RPC_TIMEOUT', '数据库维护超过等待时间，请核对任务状态。')); }, timeoutMs);
    worker.on('message', async message => {
      if (message?.type === 'before-replace') {
        try {
          await assertCurrent(); await beforeReplace(); await assertCurrent();
          if (failure) throw failure;
          committing = true;
          worker.postMessage({ type: 'replace-approved' });
        } catch (error) { cancel(error); worker.postMessage({ type: 'replace-rejected', error: serializeError(error) }); }
      } else if (message?.type === 'progress') {
        try { onProgress(message.value); } catch { /* UI progress cannot change commit truth. */ }
      } else if (message?.type === 'result') { result = message.value; settled = true; }
      else if (message?.type === 'error') { failure = deserializeError(message.error); settled = true; }
    });
    worker.on('error', error => { failure = error; });
    worker.on('exit', code => {
      clearInterval(timer); clearTimeout(deadline);
      if (!settled || code !== 0) reject(Object.assign(failure || rpcError('DATABASE_MAINTENANCE_INTERRUPTED', '数据库维护进程已退出，请根据本机维护记录核对。'), { outcome: committing ? 'unknown' : 'not-committed' }));
      else if (failure && (!committing || result === undefined)) reject(failure);
      else if (timedOut && !committing) reject(failure);
      else resolve(result);
    });
  });
}

async function run() {
  const { method, args, environment, context, operation, cancellation } = workerData;
  if (methodKind(method) !== 'exclusive') throw rpcError('DB_RPC_METHOD_FORBIDDEN', '数据库维护方法不在白名单内。');
  validateData({ method, args, environment, context });
  require('./runtime-environment').initializeStoreEnvironment({ ...environment, role: 'writer', persistentConnections: false });
  const store = require('../store'), view = new Int32Array(cancellation);
  let committing = false, lastProgress = 0;
  const controller = new AbortController();
  const assertCurrent = () => {
    if (!committing && Atomics.load(view, 0)) throw rpcError('DB_RPC_CANCELLED', '数据库维护已取消。', { outcome: 'not-committed' });
  };
  const signal = controller.signal;
  const cancellationTimer = setInterval(() => {
    if (!committing && Atomics.load(view, 0)) controller.abort(rpcError('DB_RPC_CANCELLED', '数据库维护已取消。'));
  }, 20);
  const beforeReplace = async () => {
    assertCurrent();
    await new Promise((resolve, reject) => {
      const receive = message => {
        if (!['replace-approved', 'replace-rejected'].includes(message?.type)) return;
        parentPort.off('message', receive);
        message.type === 'replace-approved' ? resolve() : reject(deserializeError(message.error));
      };
      parentPort.on('message', receive); parentPort.postMessage({ type: 'before-replace' });
    });
    assertCurrent();
    committing = true;
  };
  const onProgress = value => {
    assertCurrent();
    if (Date.now() - lastProgress < 100 && !value?.completed) return;
    lastProgress = Date.now(); parentPort.postMessage({ type: 'progress', value });
  };
  const prepared = [...args], index = ['saveState','restoreDatabaseFileFromBackup','importBusinessBackupFile'].includes(method) ? 1 : method === 'importStateAndAiSnapshot' ? 4 : 0;
  prepared[index] = { ...(prepared[index] || {}), operation, assertContext: assertCurrent, assertCurrent, beforeReplace, onProgress, signal };
  try {
    assertCurrent();
    if (method === 'checkpointDatabaseForShutdown') {
      // The trusted main starts this only after draining the worker pool.
      // Authorizing through the ordinary writer would initialize schemas again
      // during exit, defeating the dedicated minimal checkpoint connection.
      if (context.system !== true || context.authority) throw rpcError('DB_RPC_METHOD_FORBIDDEN', '关闭落盘检查仅供本机受控退出流程使用。');
    } else await store.authorizeStoreWorkerRequest(context);
    assertCurrent();
    const value = await store[method](...prepared);
    validateData(value);
    parentPort.postMessage({ type: 'result', value });
  } catch (error) { parentPort.postMessage({ type: 'error', error: serializeError(error, committing ? 'unknown' : 'not-committed') }); }
  finally { clearInterval(cancellationTimer); await store.closeStoreWorkerConnections(); parentPort.close(); }
}
if (!isMainThread) run().catch(error => { parentPort.postMessage({ type: 'error', error: serializeError(error) }); parentPort.close(); });
module.exports = { runStoreMaintenanceTask };
