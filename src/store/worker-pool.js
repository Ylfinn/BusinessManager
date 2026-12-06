"use strict";
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const trace = require('../performance-trace');
const { PROTOCOL_VERSION, methodKind, rpcError, validateData, validateIdentity, operationFingerprint, serializeError, deserializeError } = require('./rpc-protocol');

class StoreWorkerPool {
  constructor({ adapterModule, environment = {}, workerFile = path.join(__dirname, 'worker-runtime.js'), workerFactory,
    maxQueueDepth = 256, maxPendingBytes = 64 * 1024 * 1024, maxRequestBytes = 32 * 1024 * 1024,
    maxResponseBytes = 32 * 1024 * 1024, requestTimeoutMs = 5000, startupTimeoutMs = 30000, maxRequestTimeoutMs = 4 * 60 * 60 * 1000,
    resourceLimits = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 }, cancellationGraceMs = 250, onCommit, onUnknownWrite, onResolvedWrite } = {}) {
    if (typeof adapterModule !== 'string' || !path.isAbsolute(adapterModule)) throw rpcError('DB_RPC_CONFIGURATION', '数据库适配器必须使用可信绝对路径。');
    validateData(environment);
    this.configuration = { adapterModule, environment: structuredClone(environment), workerFile, resourceLimits,
      maxQueueDepth, maxPendingBytes, maxRequestBytes, maxResponseBytes, requestTimeoutMs, startupTimeoutMs, maxRequestTimeoutMs, cancellationGraceMs };
    this.workerFactory = workerFactory || ((file, options) => new Worker(file, options));
    this.onCommit = onCommit;
    this.onUnknownWrite = onUnknownWrite;
    this.onResolvedWrite = onResolvedWrite;
    this.state = 'new';
    this.slots = [];
    this.pending = new Map();
    this.pendingBytes = 0;
    this.identity = null;
    this.unknownWrites = new Map();
    this.drainWaiters = [];
    this.startPromise = null;
    this.closePromise = null;
    this.admissionsClosed = false;
  }
  start() {
    if (this.startPromise) return this.startPromise;
    if (this.state !== 'new') return Promise.reject(rpcError('DB_RPC_CLOSED', '数据库工作池不可重新启动，请建立新实例。'));
    this.state = 'starting';
    this.startPromise = (async () => {
      try {
        const writer = this.spawn('writer', 0);
        await writer.ready;
        this.identity = writer.identity;
        // All migration/index work belongs to writer initialization and must
        // finish before either read-only connection is opened.
        const readers = [this.spawn('reader', 0), this.spawn('reader', 1)];
        await Promise.all(readers.map(slot => slot.ready));
        for (const slot of readers) if (slot.identity.generation !== this.identity.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '工作线程连接到了不同账本。');
        if (this.state !== 'starting') throw rpcError('DB_RPC_CLOSED', '数据库工作池启动已取消。');
        this.state = 'running';
        return this;
      } catch (error) {
        this.state = 'failed';
        await Promise.allSettled(this.slots.map(slot => slot.worker.terminate()));
        throw error;
      }
    })();
    return this.startPromise;
  }
  spawn(role, index) {
    const epoch = crypto.randomUUID();
    const slot = { role, index, epoch, queue: [], active: null, readyState: false, closed: false, exited: false };
    slot.ready = new Promise((resolve, reject) => { slot.readyResolve = resolve; slot.readyReject = reject; });
    slot.closedPromise = new Promise((resolve, reject) => { slot.closedResolve = resolve; slot.closedReject = reject; });
    slot.exitPromise = new Promise(resolve => { slot.exitResolve = resolve; });
    // Rejections are observed by start()/close(); attach a handler during the
    // interval before close() starts waiting for an already failed worker.
    slot.closedPromise.catch(() => {});
    slot.worker = this.workerFactory(this.configuration.workerFile, { workerData: {
      protocolVersion: PROTOCOL_VERSION, epoch, role, adapterModule: this.configuration.adapterModule,
      environment: this.configuration.environment, maxRequestBytes: this.configuration.maxRequestBytes
    }, resourceLimits: this.configuration.resourceLimits });
    this.slots.push(slot);
    slot.startTimer = setTimeout(() => this.failSlot(slot, rpcError('DB_RPC_START_TIMEOUT', '数据库工作线程未及时启动。')), this.configuration.startupTimeoutMs);
    slot.worker.on('message', message => this.onMessage(slot, message));
    slot.worker.on('error', error => this.failSlot(slot, error));
    slot.worker.on('exit', code => {
      slot.exited = true;
      slot.exitResolve({ role: slot.role, index: slot.index, epoch: slot.epoch, closedByExit: true, exitCode: code });
      if (!slot.closed) this.failSlot(slot, rpcError('DB_RPC_WORKER_EXITED', `数据库工作线程已退出（${code}）。`));
    });
    return slot;
  }
  send(slot, value) {
    slot.worker.postMessage({ protocolVersion: PROTOCOL_VERSION, epoch: slot.epoch, ...value });
  }
  failSlot(slot, error) {
    if (slot.failed || slot.closed) return;
    slot.failed = true;
    clearTimeout(slot.startTimer);
    slot.readyReject(error);
    slot.closedReject(error);
    const entries = [slot.active, ...slot.queue].filter(Boolean);
    slot.active = null;
    slot.queue.length = 0;
    for (const entry of entries) {
      if (entry.kind === 'write' && entry.dispatched) this.markUnknown(entry, error);
      this.settle(entry, false, entry.kind === 'write' && entry.dispatched ? this.unknownError(entry, error)
        : rpcError('DB_RPC_WORKER_UNAVAILABLE', '数据库工作线程不可用，本次请求未提交。', { outcome: 'not-committed', cause: error }));
      this.remove(entry);
    }
    // Terminating an intentionally cancelled read during close must not reject
    // already admitted writes. All other worker failures require recovery.
    if (!(slot.role === 'reader' && slot.cancelledForClose && this.admissionsClosed)) {
      this.state = this.state === 'closing' ? 'closing' : 'failed';
      for (const other of this.slots) if (other !== slot) {
        for (const entry of other.queue.splice(0)) { this.settle(entry, false, rpcError('DB_RPC_WORKER_UNAVAILABLE', '数据库工作池需要恢复。', { outcome: 'not-committed' })); this.remove(entry); }
      }
    }
    this.notifyDrain();
  }
  unknownError(entry, cause) {
    return rpcError('DB_MUTATION_OUTCOME_UNKNOWN', '数据库可能已经提交此操作。请先核对操作回执，不能重复提交。', {
      outcome: 'unknown', operationId: entry.operationId, requestId: entry.requestId, cause
    });
  }
  markUnknown(entry, cause) {
    if (this.unknownWrites.has(entry.operationId)) return;
    const value = { operationId: entry.operationId, requestId: entry.requestId, method: entry.method,
      generation: entry.message.expected.generation, reason: cause?.code || 'DB_RPC_FAILED' };
    this.unknownWrites.set(entry.operationId, value);
    try { this.onUnknownWrite?.(value); } catch {}
  }
  resolveUnknown(entry, outcome, identity = null) {
    const pending = this.unknownWrites.get(entry.operationId);
    if (!pending || pending.requestId !== entry.requestId) return;
    this.unknownWrites.delete(entry.operationId);
    try { this.onResolvedWrite?.({ ...pending, ...(identity || {}), outcome }); } catch {}
  }
  onMessage(slot, message) {
    if (!message || message.protocolVersion !== PROTOCOL_VERSION || message.epoch !== slot.epoch || slot.failed) return;
    if (message.type === 'fatal') { this.failSlot(slot, deserializeError(message.error)); return; }
    if (message.type === 'ready') {
      try {
        if (slot.readyState || message.role !== slot.role) throw rpcError('DB_RPC_PROTOCOL_ERROR', '数据库工作线程握手无效。');
        slot.identity = validateIdentity(message);
        slot.readyState = true;
        clearTimeout(slot.startTimer);
        slot.readyResolve(slot.identity);
      } catch (error) { this.failSlot(slot, error); }
      return;
    }
    if (message.type === 'closed') {
      slot.closed = true;
      slot.closedResolve({ role: slot.role, index: slot.index, epoch: slot.epoch });
      return;
    }
    if (message.type === 'close-error') { slot.closedReject(deserializeError(message.error)); return; }
    const entry = slot.active;
    if (!entry || entry.requestId !== message.requestId) return;
    if (message.type === 'started') { entry.started = true; if (trace.enabled) entry.workerStartedAt = trace.epochNow(); return; }
    if (message.type === 'progress') {
      if (entry.settled || typeof entry.onProgress !== 'function') return;
      try {
        validateData(message.value, { maxBytes: 64 * 1024 });
        Promise.resolve(entry.onProgress(message.value, { requestId: entry.requestId })).catch(() => {});
      } catch {}
      return;
    }
    if (message.type === 'chunk') {
      const acknowledge = error => {
        if (!slot.failed && !slot.closed) this.send(slot, { type: 'chunk-ack', requestId: entry.requestId, sequence: message.sequence, ...(error ? { error: serializeError(error) } : {}) });
      };
      if (entry.settled) { acknowledge(rpcError('DB_RPC_CANCELLED', '接收方已经取消请求。')); return; }
      Promise.resolve().then(() => {
        validateData(message.value, { maxBytes: 4 * 1024 * 1024 });
        if (typeof entry.onChunk !== 'function') throw rpcError('DB_RPC_CHUNK_UNEXPECTED', '请求未登记数据批次接收器。');
        return entry.onChunk(message.value, { sequence: message.sequence, requestId: entry.requestId });
      }).then(() => acknowledge(), acknowledge);
      return;
    }
    if (!['result', 'error'].includes(message.type)) return;
    slot.active = null;
    try {
      if (message.type === 'error') {
        const error = deserializeError(message.error);
        error.operationId ||= entry.operationId;
        if (entry.kind === 'write' && error.outcome === 'committed') {
          // Recovery failures intentionally commit attempt counters. A proved
          // commit is a business error, not an uncertain transport outcome.
          const identity = validateIdentity(error);
          if (identity.generation !== entry.message.expected.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '数据库错误回执不属于请求账本。');
          if (this.identity && identity.revision < this.identity.revision && !message.replayed) throw rpcError('DB_RPC_REVISION_REGRESSION', '数据库错误回执版本发生倒退。');
          if (!this.identity || identity.revision >= this.identity.revision) this.identity = identity;
          slot.identity = identity;
          this.resolveUnknown(entry, 'committed', identity);
          error.replayed = message.replayed === true;
          try { this.onCommit?.({ ...identity, operationId: entry.operationId, replayed: error.replayed, errorCode: error.code }); } catch {}
          this.settle(entry, false, error);
        } else {
          if (entry.kind === 'write' && error.outcome === 'not-committed') this.resolveUnknown(entry, 'not-committed');
          if (entry.kind === 'write' && error.outcome !== 'not-committed') this.markUnknown(entry, error);
          this.settle(entry, false, entry.kind === 'write' && error.outcome !== 'not-committed' ? this.unknownError(entry, error) : error);
        }
      } else {
        const identity = validateIdentity(message);
        validateData(message.result, { maxBytes: entry.message.maxResponseBytes });
        if (message.resultEncoding !== undefined) {
          const transport = require('./result-transport');
          if (message.resultEncoding !== transport.ENCODING) throw rpcError('DB_RPC_RESULT_ENCODING', '数据库结果编码版本不支持。');
          message.result = trace.measure('responseDecodingMs', () => transport.unpackResult(message.result));
        }
        if (identity.generation !== entry.message.expected.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '数据库响应不属于请求账本。');
        if (slot.role === 'writer') {
          if (this.identity && identity.generation === this.identity.generation && identity.revision < this.identity.revision && !message.replayed) throw rpcError('DB_RPC_REVISION_REGRESSION', '数据库持久版本发生倒退。');
          if (!this.identity || identity.revision >= this.identity.revision) this.identity = identity;
          if (message.committed) { try { this.onCommit?.({ ...identity, operationId: entry.operationId, replayed: message.replayed === true }); } catch {} }
        }
        slot.identity = identity;
        if (entry.kind === 'write') this.resolveUnknown(entry, message.committed ? 'committed' : 'not-committed', identity);
        this.settle(entry, true, { result: message.result, ...identity, committed: message.committed === true,
          replayed: message.replayed === true, operationId: entry.operationId,
          workerId: slot.role + ':' + slot.index, workerEpoch: slot.epoch });
      }
    } catch (error) {
      if (entry.kind === 'write') this.markUnknown(entry, error);
      this.settle(entry, false, entry.kind === 'write' ? this.unknownError(entry, error) : error);
    } finally {
      this.remove(entry);
      this.dispatch(slot);
      this.notifyDrain();
    }
  }
  settle(entry, success, value) {
    if (entry.settled) return;
    if (trace.enabled) trace.record({ kind: 'worker-roundtrip', requestId: entry.requestId, method: trace.label(entry.method),
      module: trace.label(entry.message.args[0]?.module), action: trace.label(typeof entry.message.args[0] === 'string' ? entry.message.args[0] : entry.message.args[0]?.action),
      role: entry.slot.role, workerId: entry.slot.role + ':' + entry.slot.index, background: entry.background,
      queryShape: entry.kind === 'read' && entry.message.args[0]?.module ? {
        suggest: entry.message.args[0].suggest === true,
        page: Number(entry.message.args[0].page) || null, pageSize: Number(entry.message.args[0].pageSize) || null,
        filterFields: Object.keys(entry.message.args[0].filters || {}).map(trace.label).sort(),
        suggestionFields: (Array.isArray(entry.message.args[0].suggestionFields) ? entry.message.args[0].suggestionFields : []).map(trace.label)
      } : undefined,
      startedAt: entry.queuedAt, durationMs: trace.epochNow() - entry.queuedAt,
      queueMs: entry.dispatchedAt ? entry.dispatchedAt - entry.queuedAt : null,
      startedMessageMs: entry.workerStartedAt && entry.dispatchedAt ? entry.workerStartedAt - entry.dispatchedAt : null,
      requestBytes: entry.bytes, success, errorCode: success ? undefined : trace.label(value?.code), outcome: success ? (value?.committed ? 'committed' : 'read') : trace.label(value?.outcome) });
    entry.settled = true;
    clearTimeout(entry.timer);
    if (entry.signal && entry.abortListener) entry.signal.removeEventListener('abort', entry.abortListener);
    if (success) entry.resolve(value); else entry.reject(value);
  }
  remove(entry) {
    clearTimeout(entry.cancelTimer);
    if (!this.pending.delete(entry.requestId)) return;
    this.pendingBytes = Math.max(0, this.pendingBytes - entry.bytes);
  }
  cancel(entry, code) {
    if (entry.settled) return;
    Atomics.store(entry.cancellationView, 0, 1);
    Atomics.notify(entry.cancellationView, 0);
    const error = rpcError(code, code === 'DB_RPC_TIMEOUT' ? '数据库请求超过等待时间。' : '数据库请求已经取消。', { status: 499, outcome: 'not-committed' });
    if (entry.dispatched) {
      if (entry.kind === 'write') { this.markUnknown(entry, error); this.settle(entry, false, this.unknownError(entry, error)); }
      else this.settle(entry, false, error);
      try { this.send(entry.slot, { type: 'cancel', requestId: entry.requestId }); } catch (sendError) { this.failSlot(entry.slot, sendError); }
      if (entry.kind === 'read') entry.cancelTimer = setTimeout(() => {
        if (entry.slot.active === entry) void entry.slot.worker.terminate().catch(error => this.failSlot(entry.slot, error));
      }, this.configuration.cancellationGraceMs);
    } else {
      entry.slot.queue = entry.slot.queue.filter(candidate => candidate !== entry);
      this.settle(entry, false, error);
      this.remove(entry);
      this.notifyDrain();
    }
  }
  async request(method, args = [], options = {}) {
    const kind = methodKind(method);
    if (kind === 'exclusive') throw rpcError('DB_RPC_MAINTENANCE_REQUIRED', '替换账本前必须关闭工作池并取得排他维护租约。');
    if (!Array.isArray(args)) throw rpcError('DB_RPC_DATA_INVALID', '数据库方法参数必须使用数组。');
    if (this.admissionsClosed) throw rpcError(options.workerEpoch ? 'DB_RPC_HANDLE_EXPIRED' : 'DB_RPC_CLOSED', '数据库工作池已经停止接收请求。', { outcome: 'not-committed' });
    if (options.signal?.aborted) throw rpcError('DB_RPC_CANCELLED', '数据库请求已经取消。', { outcome: 'not-committed' });
    if (options.workerEpoch && ['closed', 'closing', 'failed'].includes(this.state)) throw rpcError('DB_RPC_HANDLE_EXPIRED', '报表工作线程已经关闭，请重新生成快照。');
    await this.start();
    if (this.state !== 'running' || this.admissionsClosed) throw rpcError('DB_RPC_CLOSED', '数据库工作池当前不接收新请求。', { outcome: 'not-committed' });
    if (kind === 'write' && this.unknownWrites.size) throw rpcError('DB_WRITER_RECOVERY_REQUIRED', '有待核对的数据库提交，请先核对回执并恢复工作池。', { outcome: 'not-committed' });
    const expected = { generation: options.expectedGeneration ?? this.identity.generation,
      ...(options.expectedRevision === null ? {} : { revision: options.expectedRevision ?? this.identity.revision }) };
    if (typeof expected.generation !== 'string' || !expected.generation || (expected.revision !== undefined && (!Number.isSafeInteger(expected.revision) || expected.revision < 0))) throw rpcError('DB_RPC_IDENTITY_INVALID', '请求的账本代次或版本无效。');
    const requestId = crypto.randomUUID(), actorKey = String(options.actorKey || 'system');
    const operationId = kind === 'write' ? String(options.operationId || crypto.randomUUID()) : null;
    if (actorKey.length > 200 || (operationId && !/^[A-Za-z0-9:_.-]{1,160}$/.test(operationId))) throw rpcError('DB_RPC_DATA_INVALID', '数据库操作身份无效。');
    const requestedTimeout = Number(options.timeoutMs ?? this.configuration.requestTimeoutMs);
    if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) throw rpcError('DB_RPC_CONFIGURATION', '数据库请求超时时间无效。');
    if (options.signal && (typeof options.signal.addEventListener !== 'function' || typeof options.signal.removeEventListener !== 'function' || typeof options.signal.aborted !== 'boolean')) throw rpcError('DB_RPC_CONFIGURATION', '数据库请求取消信号无效。');
    const timeoutMs = Math.max(1, Math.min(this.configuration.maxRequestTimeoutMs, requestedTimeout));
    const message = { type: 'request', requestId, method, args, context: options.context || {}, expected, actorKey,
      deadlineAt: Date.now() + timeoutMs, maxResponseBytes: this.configuration.maxResponseBytes };
    let bytes = trace.measure('requestValidationMs', () => validateData(message, { maxBytes: this.configuration.maxRequestBytes }));
    if (operationId) message.operation = { id: operationId, fingerprint: operationFingerprint(method, args, actorKey, expected.generation) };
    bytes += 300;
    if (this.pending.size >= this.configuration.maxQueueDepth || this.pendingBytes + bytes > this.configuration.maxPendingBytes) throw rpcError('DB_RPC_QUEUE_FULL', '数据库请求队列已满，请稍后重试。', { status: 429, outcome: 'not-committed' });
    let candidates = this.slots.filter(slot => slot.role === (kind === 'write' ? 'writer' : 'reader') && !slot.failed && !slot.closed);
    let slot = options.workerId !== undefined ? candidates.find(candidate => candidate.role + ':' + candidate.index === options.workerId)
      : options.affinity === undefined ? null : candidates.find(candidate => candidate.index === options.affinity);
    if ((options.workerId !== undefined || options.affinity !== undefined) && !slot) throw rpcError('DB_RPC_AFFINITY_INVALID', '指定的报表工作线程不可用。');
    if (options.workerEpoch !== undefined && (!slot || slot.epoch !== options.workerEpoch)) throw rpcError('DB_RPC_HANDLE_EXPIRED', '报表工作线程代次已经变化，请重新生成快照。');
    if (!slot && kind === 'read') {
      if (options.background === true) slot = candidates.find(candidate => candidate.index === 1);
      else {
        // An export/backup can run for hours. Its queue length is not an
        // estimate of its remaining work; keep new interactive reads off it.
        const interactive = candidates.filter(candidate => !candidate.active?.background && !candidate.queue.some(entry => entry.background));
        if (interactive.length) candidates = interactive;
      }
    }
    slot ||= candidates.sort((a, b) => a.queue.length + Number(Boolean(a.active)) - b.queue.length - Number(Boolean(b.active)))[0];
    if (!slot) throw rpcError('DB_RPC_WORKER_UNAVAILABLE', '没有可用的数据库工作线程。', { outcome: 'not-committed' });
    return new Promise((resolve, reject) => {
      const cancellationFlag = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
      const entry = { requestId, method, kind, operationId, message: { ...trace.measure('structuredCloneMs', () => structuredClone(message)), cancellationFlag }, cancellationView: new Int32Array(cancellationFlag), bytes, slot, resolve, reject,
        queuedAt: trace.enabled ? trace.epochNow() : 0,
        signal: options.signal, onChunk: options.onChunk, onProgress: options.onProgress, settled: false, dispatched: false, background: options.background === true,
        automaticRevision: kind === 'write' && options.expectedRevision === undefined };
      entry.timer = setTimeout(() => this.cancel(entry, 'DB_RPC_TIMEOUT'), timeoutMs);
      if (entry.signal) { entry.abortListener = () => this.cancel(entry, 'DB_RPC_CANCELLED'); entry.signal.addEventListener('abort', entry.abortListener, { once: true }); }
      this.pending.set(requestId, entry); this.pendingBytes += bytes;
      // Abandoned handles must be released before another queued long export.
      // This does not reorder writes or preempt a read that is already active.
      if (['disposeReportReadSnapshot', 'disposeDashboardSalesProjection'].includes(method)) slot.queue.unshift(entry);
      else slot.queue.push(entry);
      if (entry.signal?.aborted) this.cancel(entry, 'DB_RPC_CANCELLED');
      else this.dispatch(slot);
    });
  }
  async call(method, args = [], options = {}) { return (await this.request(method, args, options)).result; }
  dispatch(slot) {
    if (slot.active || slot.failed || slot.closed || !slot.readyState || !['running', 'closing'].includes(this.state)) return;
    if (slot.role === 'writer' && this.unknownWrites.size) {
      for (const entry of slot.queue.splice(0)) { this.settle(entry, false, rpcError('DB_WRITER_RECOVERY_REQUIRED', '有待核对的数据库提交。', { outcome: 'not-committed' })); this.remove(entry); }
      this.notifyDrain(); return;
    }
    const entry = slot.queue.shift();
    if (!entry) return;
    // Automatic revisions describe the serial writer at first dispatch. An
    // earlier queued system write must not stale an otherwise current action.
    // Explicit caller revisions remain immutable and are checked in SQLite.
    if (entry.automaticRevision && !entry.dispatched) entry.message.expected.revision = this.identity.revision;
    slot.active = entry; entry.dispatched = true;
    if (trace.enabled) entry.dispatchedAt = trace.epochNow();
    try { this.send(slot, entry.message); } catch (error) { this.failSlot(slot, error); }
  }
  notifyDrain() {
    if (this.slots.some(slot => slot.active || slot.queue.length)) return;
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }
  drain() {
    if (!this.slots.some(slot => slot.active || slot.queue.length)) return Promise.resolve();
    return new Promise(resolve => this.drainWaiters.push(resolve));
  }
  close({ timeoutMs = 10000, cancelReads = false } = {}) {
    this.admissionsClosed = true;
    if (cancelReads) for (const entry of this.pending.values()) if (entry.kind === 'read') {
      entry.slot.cancelledForClose = true;
      this.cancel(entry, 'DB_RPC_CANCELLED');
    }
    if (this.closePromise) return this.closePromise;
    if (this.state === 'new') { this.state = 'closed'; return Promise.resolve({ closed: true, acknowledged: [] }); }
    this.closePromise = (async () => {
      if (this.state === 'starting') await this.startPromise;
      this.state = 'closing';
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(rpcError('DB_RPC_CLOSE_TIMEOUT', '数据库工作线程尚未全部确认关闭，不能开始替换账本。', { unknownOperations: [...this.unknownWrites.values()] })), timeoutMs); });
      try {
        return await Promise.race([(async () => {
          await this.drain();
          for (const slot of this.slots) if (!slot.failed && !slot.closed) this.send(slot, { type: 'close' });
          const acknowledged = await Promise.all(this.slots.map(slot => slot.failed ? slot.exitPromise : slot.closedPromise));
          await Promise.allSettled(this.slots.map(slot => slot.worker.terminate()));
          this.state = 'closed';
          return { closed: true, acknowledged, unknownOperations: [...this.unknownWrites.values()] };
        })(), timeout]);
      } finally { clearTimeout(timer); }
    })();
    return this.closePromise;
  }
  status() {
    return { state: this.state, identity: this.identity ? { ...this.identity } : null, pending: this.pending.size, pendingBytes: this.pendingBytes,
      unknownOperations: [...this.unknownWrites.values()], workers: this.slots.map(slot => ({ role: slot.role, index: slot.index, epoch: slot.epoch,
        ready: slot.readyState, active: Boolean(slot.active), queued: slot.queue.length, closed: slot.closed,
        cancelledForClose: Boolean(slot.cancelledForClose), failed: Boolean(slot.failed) })) };
  }
}
function createStoreWorkerPool(options) { return new StoreWorkerPool(options); }
module.exports = { createStoreWorkerPool, StoreWorkerPool };
