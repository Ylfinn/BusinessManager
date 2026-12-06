"use strict";
const { isMainThread, parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
const trace = require('../performance-trace');
const resultTransport = require('./result-transport');
const { PROTOCOL_VERSION, methodKind, rpcError, validateData, validateIdentity, checkIdentity, operationFingerprint, serializeError, deserializeError } = require('./rpc-protocol');

async function runStoreWorker(port, configuration) {
  const { role, epoch, adapterModule, environment = {} } = configuration;
  if (configuration.protocolVersion !== PROTOCOL_VERSION || !['writer', 'reader'].includes(role) || !epoch
      || typeof adapterModule !== 'string' || !path.isAbsolute(adapterModule)) throw rpcError('DB_RPC_CONFIGURATION', '数据库工作线程配置无效。');
  validateData(environment);
  const factory = require(adapterModule).createStoreWorkerAdapter;
  if (typeof factory !== 'function') throw rpcError('DB_RPC_ADAPTER_INVALID', '数据库工作线程缺少适配器。');
  const adapter = await trace.run('worker-adapter', { role }, () => factory({ role, environment }));
  if (!adapter || !['execute', 'identity', 'close'].every(name => typeof adapter[name] === 'function')) throw rpcError('DB_RPC_ADAPTER_INVALID', '数据库工作线程适配器接口不完整。');
  let active = null, closing = false, closed = false, pumping = false, closeInProgress = false;
  const queue = [], chunks = new Map();
  const send = message => trace.measure('postMessageMs', () => port.postMessage({ protocolVersion: PROTOCOL_VERSION, epoch, ...message }));
  const initialized = await trace.run('worker-initialize', { role }, () => adapter.initialize?.());
  const initialIdentity = validateIdentity(initialized || await adapter.identity());

  const assertActive = request => {
    if (Atomics.load(request.cancellationView, 0) !== 0 || request.controller.signal.aborted || Date.now() > request.deadlineAt) {
      throw rpcError('DB_RPC_CANCELLED', '数据库请求已经取消。', { status: 499 });
    }
  };
  async function execute(request) {
    let executing = false, committed = null;
    const kind = methodKind(request.method);
    try {
      if ((role === 'reader' && kind !== 'read') || kind === 'exclusive') throw rpcError('DB_RPC_ROLE_FORBIDDEN', '此数据库操作不允许在当前工作线程执行。', { status: 403 });
      assertActive(request);
      const before = validateIdentity(await adapter.identity());
      checkIdentity(before, { generation: request.expected.generation }, kind);
      // The adapter rechecks the trusted actor against authoritative rows; a
      // renderer-provided access flag can never authorize a transaction.
      await adapter.authorize?.(request);
      assertActive(request);
      if (kind === 'write' && request.operation && typeof adapter.lookupReceipt === 'function') {
        const receipt = await adapter.lookupReceipt({ ...request.operation, method: request.method, actorKey: request.actorKey, generation: before.generation });
        assertActive(request);
        if (receipt) {
          if (receipt.fingerprint !== request.operation.fingerprint) throw rpcError('DB_RPC_IDEMPOTENCY_CONFLICT', '同一操作编号的内容不一致。', { status: 409 });
          const identity = validateIdentity(receipt.identity);
          if (identity.generation !== before.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '操作回执不属于当前账本。', { status: 409 });
          if (receipt.error) {
            const error = deserializeError({ ...receipt.error, ...identity, outcome: 'committed' });
            send({ type: 'error', requestId: request.requestId, error: serializeError(error, 'committed'),
              operationId: request.operation.id, replayed: true });
            return;
          }
          const wireResult = resultTransport.packResult(receipt.result);
          validateData(wireResult, { maxBytes: request.maxResponseBytes });
          send({ type: 'result', requestId: request.requestId, result: wireResult, resultEncoding: resultTransport.ENCODING, ...identity, committed: true, replayed: true, operationId: request.operation.id });
          return;
        }
      }
      checkIdentity(before, request.expected, kind);
      assertActive(request);
      executing = true;
      let chunkSequence = 0, chunkInFlight = false, lastProgressAt = -Infinity, lastProgressPhase = '';
      const reportProgress = value => {
        assertActive(request);
        validateData(value, { maxBytes: 64 * 1024 });
        const now = performance.now();
        const openingPhase = request.context?.fundsOpeningMaintenance === true
          && (value.phase !== lastProgressPhase || value.phaseComplete === true);
        if (now - lastProgressAt < 100 && !openingPhase && value.phaseStarted !== true && value.phaseComplete !== true) return;
        lastProgressAt = now;
        lastProgressPhase = value.phase || '';
        send({ type: 'progress', requestId: request.requestId, value });
      };
      const emitChunk = async value => {
        assertActive(request);
        if (chunkInFlight) throw rpcError('DB_RPC_CHUNK_CONCURRENT', '数据库批次必须等待上一批确认。');
        validateData(value, { maxBytes: 4 * 1024 * 1024 });
        chunkInFlight = true;
        const sequence = ++chunkSequence, key = request.requestId + ':' + sequence;
        try { await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { chunks.delete(key); reject(rpcError('DB_RPC_CHUNK_TIMEOUT', '导出接收方未及时确认数据。')); }, 30000);
          chunks.set(key, { resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } });
          send({ type: 'chunk', requestId: request.requestId, sequence, value });
        }); } finally { chunkInFlight = false; }
        assertActive(request);
      };
      const response = await trace.measureAsync('executeMs', () => adapter.execute({ method: request.method, args: request.args, context: request.context,
        expected: request.expected, operation: request.operation, actorKey: request.actorKey,
        signal: request.controller.signal, assertCurrent: () => assertActive(request), emitChunk, reportProgress }));
      if (!response || !Object.hasOwn(response, 'result')) throw rpcError('DB_RPC_ADAPTER_RESULT', '数据库适配器未返回结果信封。');
      committed = typeof response.committed === 'boolean' ? response.committed : null;
      if (kind === 'write' && typeof response.committed !== 'boolean') throw rpcError('DB_RPC_ADAPTER_RESULT', '数据库适配器未说明提交结果。');
      const identity = validateIdentity(response.identity || await adapter.identity());
      checkIdentity(identity, { generation: request.expected.generation }, kind);
      if (kind === 'read') assertActive(request);
      const wireResult = response.wireResult || trace.measure('responseEncodingMs', () => resultTransport.packResult(response.result));
      trace.measure('responseValidationMs', () => validateData(wireResult, { maxBytes: request.maxResponseBytes }));
      send({ type: 'result', requestId: request.requestId, result: wireResult, resultEncoding: resultTransport.ENCODING, ...identity, committed,
        replayed: response.replayed === true, operationId: request.operation?.id || null });
    } catch (error) {
      const outcome = kind === 'read' || !executing || committed === false || error?.outcome === 'not-committed' ? 'not-committed'
        : committed || error?.outcome === 'committed' ? 'committed' : 'unknown';
      send({ type: 'error', requestId: request.requestId, error: serializeError(error, outcome), operationId: request.operation?.id || null });
    } finally {
      for (const [key, waiter] of chunks) if (key.startsWith(request.requestId + ':')) {
        chunks.delete(key); waiter.reject(rpcError('DB_RPC_CANCELLED', '数据库请求已经结束。'));
      }
    }
  }
  async function finishClose() {
    if (!closing || closed || active || queue.length || closeInProgress) return;
    closeInProgress = true;
    try {
      await adapter.close();
      closed = true;
      send({ type: 'closed' });
      port.close();
    } catch (error) { closeInProgress = false; send({ type: 'close-error', error: serializeError(error) }); }
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        active = queue.shift();
        send({ type: 'started', requestId: active.requestId });
        await trace.run('worker-request', { requestId: active.requestId, method: active.method, module: active.args[0]?.module,
          action: typeof active.args[0] === 'string' ? active.args[0] : active.args[0]?.action, role }, () => execute(active));
        active = null;
      }
    } finally { pumping = false; await finishClose(); }
  }
  port.on('message', message => {
    if (!message || message.protocolVersion !== PROTOCOL_VERSION || message.epoch !== epoch || closed) return;
    if (message.type === 'cancel') {
      const request = active?.requestId === message.requestId ? active : queue.find(entry => entry.requestId === message.requestId);
      request?.controller.abort(rpcError('DB_RPC_CANCELLED', '数据库请求已经取消。', { status: 499 }));
      for (const [key, waiter] of chunks) if (key.startsWith(message.requestId + ':')) {
        chunks.delete(key); waiter.reject(rpcError('DB_RPC_CANCELLED', '数据库请求已经取消。'));
      }
      return;
    }
    if (message.type === 'chunk-ack') {
      const key = message.requestId + ':' + message.sequence, waiter = chunks.get(key);
      if (!waiter) return;
      chunks.delete(key);
      if (message.error) waiter.reject(deserializeError(message.error));
      else waiter.resolve();
      return;
    }
    if (message.type === 'close') { closing = true; void finishClose(); return; }
    if (message.type !== 'request') return;
    try {
      if (closing) throw rpcError('DB_RPC_CLOSED', '数据库工作线程正在关闭。');
      // This flag is created only by the trusted pool, outside renderer/context
      // data. Atomics remains observable while synchronous SQLite blocks this
      // worker's MessagePort and AbortController event delivery.
      const { cancellationFlag, ...data } = message;
      validateData(data, { maxBytes: configuration.maxRequestBytes || 32 * 1024 * 1024 });
      if (!(cancellationFlag instanceof SharedArrayBuffer) || cancellationFlag.byteLength !== Int32Array.BYTES_PER_ELEMENT) throw rpcError('DB_RPC_DATA_INVALID', '数据库请求缺少可信取消标志。');
      if (!message.requestId || !Array.isArray(message.args) || !message.expected || !Number.isFinite(message.deadlineAt)) throw rpcError('DB_RPC_DATA_INVALID', '数据库请求信封无效。');
      methodKind(message.method);
      if (queue.length >= 256 || active?.requestId === message.requestId || queue.some(entry => entry.requestId === message.requestId)) throw rpcError('DB_RPC_QUEUE_FULL', '数据库请求过多或请求编号重复。');
      if (message.operation && message.operation.fingerprint !== operationFingerprint(message.method, message.args, message.actorKey, message.expected.generation)) throw rpcError('DB_RPC_DATA_INVALID', '数据库操作指纹不一致。');
      queue.push({ ...data, cancellationView: new Int32Array(cancellationFlag), controller: new AbortController() });
      void pump();
    } catch (error) { send({ type: 'error', requestId: message.requestId, error: serializeError(error) }); }
  });
  send({ type: 'ready', role, ...initialIdentity });
}

if (!isMainThread) runStoreWorker(parentPort, workerData).catch(error => {
  try { parentPort.postMessage({ protocolVersion: PROTOCOL_VERSION, epoch: workerData?.epoch, type: 'fatal', error: serializeError(error) }); }
  finally { parentPort.close(); }
});
module.exports = { runStoreWorker };
