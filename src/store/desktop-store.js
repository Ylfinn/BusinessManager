'use strict';
// Electron-facing facade. Business SQL executes in the fixed worker pool after
// startup recovery has explicitly enabled it. Maintenance/probe entrypoints
// retain their independent lifecycle until their caller drains the pool.
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { app } = require('electron');
const { METHODS, methodKind, rpcError, operationFingerprint, deserializeError } = require('./rpc-protocol');
const { createStoreWorkerPool } = require('./worker-pool');
const { authorityFingerprint } = require('./worker-control');
const performanceTrace = require('../performance-trace');
const contexts = new AsyncLocalStorage();
const checkingGuard = new AsyncLocalStorage();
const activeRequests = new Set();
let pool = null, enabled = false, allowStartupDirect = true, hooks = {}, directModule = null;
let recoveryPromise = null;
let exclusiveInProgress = false;
let validatedPool = null;
let workerCloseEpoch = 0, workerStopRequested = false;
const direct = () => directModule ||= require('../store');
const dataRoot = () => require('../shared/storage-paths').businessStorageRoot(app);
const reportSnapshotWork = require('./report-snapshot-work');
const operationJournal = () => require('./operation-journal').createOperationJournal(dataRoot());
function finishOperationTicket(ticket, outcome) {
  try { operationJournal().finish(ticket.id); }
  catch (error) {
    // Cleanup is recoverable from the atomic receipt on the next startup.
    // Windows file locks must never change the recorded business outcome.
    try { hooks.onReceiptCleanupFailure?.({ operationId: ticket.id, outcome, error }); } catch {}
  }
}
const legacyMode = () => process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE === '1'
  || process.env.BUSINESS_MANAGER_PACKAGE_PROBE === '1'
  || ['--update-probe','--update-source-backup','--maintenance','--money-maintenance'].some(value => process.argv.includes(value));

function workerEnvironment() {
  return { dataRoot: dataRoot(), appDataRoot: app.getPath('appData'), tempRoot: app.getPath('temp'),
    appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged,
    version: app.getVersion(), dataContract: require('../release-config').loadReleaseConfig(app).dataContract };
}

function configureDesktopStore(value = {}) { hooks = { ...hooks, ...value }; }
function withStoreRequestContext(context, callback) { return contexts.run(context || { system: true }, callback); }
function withBackgroundStoreRequestContext(callback) {
  return contexts.run({ ...(contexts.getStore() || { system: true }), background: true }, callback);
}
function invalidateStoreRequests(sessionGeneration) {
  for (const entry of activeRequests) {
    if (sessionGeneration === undefined || entry.sessionGeneration === sessionGeneration) {
      entry.controller.abort(rpcError('SESSION_EXPIRED', '登录、权限或账本已变化，请重新确认操作。', { status: 401 }));
    }
  }
}
function cancelStoreTask(taskId, sessionGeneration, allowSystem = false) {
  for (const entry of activeRequests) if (entry.taskId === taskId && (entry.sessionGeneration === sessionGeneration || (allowSystem && !entry.sessionGeneration)) && entry.cancellable) {
    entry.controller.abort(rpcError('DB_RPC_CANCELLED', '任务已请求取消。')); return { cancelled: true };
  }
  return { cancelled: false };
}
function setStoreScopeAssertion(action, state) {
  const context = contexts.getStore();
  if (context) context.scopeAssertion = { action, fingerprint: require('./worker-control').scopeFingerprint(state) };
}

async function startStoreWorkers(expectedCloseEpoch = workerCloseEpoch) {
  if (legacyMode()) return null;
  if (expectedCloseEpoch !== workerCloseEpoch) throw rpcError('DATABASE_MAINTENANCE_BUSY', '数据库正在维护或关闭，请稍后重试。', { status: 423 });
  const startupEpoch = workerCloseEpoch;
  allowStartupDirect = false;
  if (pool && pool.status().state !== 'closed') {
    if (pool.status().state !== 'running' || validatedPool !== pool) throw rpcError('DB_WRITER_RECOVERY_REQUIRED', '数据库工作池尚未完成关闭或回执核对。', { status: 423 });
    workerStopRequested = false;
    enabled = true; return pool;
  }
  workerStopRequested = false;
  pool = createStoreWorkerPool({
    adapterModule: path.join(__dirname, 'worker-adapter.js'),
    environment: workerEnvironment(),
    // Initial migrations/index builds are measured as maintenance, separately
    // from a clean ordinary startup. Normal request deadlines stay at five seconds.
    startupTimeoutMs: 10 * 60 * 1000,
    onUnknownWrite: value => hooks.onUnknownWrite?.(value)
  });
  const startupPool = pool;
  const assertStartupCurrent = () => {
    if (pool !== startupPool || workerCloseEpoch !== startupEpoch || workerStopRequested || startupPool.status().state !== 'running') {
      throw rpcError('DATABASE_MAINTENANCE_BUSY', '数据库正在维护或关闭，请稍后重试。', { status: 423 });
    }
  };
  await startupPool.start();
  assertStartupCurrent();
  // No previous worker connection is alive when a new pool is admitted. Missing
  // receipts now prove rollback; existing receipts prove commit without replay.
  const recovered = [];
  for (const ticket of operationJournal().pending()) {
    const maintenance = ['importStateAndAiSnapshot','importBusinessBackupFile'].includes(ticket.method);
    if (!maintenance && ticket.generation !== startupPool.status().identity.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '待核对操作属于另一账本，请保留回执进行维护核对。', { operationId: ticket.id, outcome: 'unknown' });
    const receipt = await startupPool.call(maintenance ? 'queryMaintenanceReceipt' : 'queryMutationReceipt', [{ ...ticket, sourceGeneration: ticket.generation }], { context: { system: true }, actorKey: 'system:startup-receipt', expectedRevision: null });
    assertStartupCurrent();
    if (!receipt && ticket.generation !== startupPool.status().identity.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '账本发生变化但缺少维护提交回执，请保留证据核对。', { operationId: ticket.id, outcome: 'unknown' });
    if (receipt && receipt.fingerprint !== ticket.fingerprint) throw rpcError('DB_RPC_IDEMPOTENCY_CONFLICT', '本机操作记录与提交回执不一致，请进行维护核对。');
    recovered.push({ operationId: ticket.id, method: ticket.method, actorKey: ticket.actorKey, committed: Boolean(receipt),
      generation: ticket.generation, ...(receipt ? { revision: receipt.identity.revision } : {}) });
    finishOperationTicket(ticket, receipt ? 'committed' : 'not-committed');
  }
  assertStartupCurrent();
  validatedPool = startupPool; enabled = true;
  if (recovered.length) hooks.onRecoveredOperations?.(recovered);
  assertStartupCurrent();
  return startupPool;
}

async function recoverPoolConnections(failedPool) {
  if (!recoveryPromise) recoveryPromise = (async () => {
    if (pool === failedPool) {
      const recoveryEpoch = workerCloseEpoch;
      if (workerStopRequested || exclusiveInProgress) throw rpcError('DATABASE_MAINTENANCE_BUSY', '数据库正在维护或关闭，请稍后重试。', { status: 423 });
      await drainStoreWorkers({ timeoutMs: 60000, cancelReads: true });
      if (workerCloseEpoch !== recoveryEpoch || workerStopRequested || exclusiveInProgress) throw rpcError('DATABASE_MAINTENANCE_BUSY', '数据库正在维护或关闭，请稍后重试。', { status: 423 });
      await startStoreWorkers();
    }
  })().finally(() => { recoveryPromise = null; });
  await recoveryPromise;
}

async function recoverWriteOutcome(failedPool, ticket) {
  let receipt;
  try {
    await recoverPoolConnections(failedPool);
    if (pool.status().identity?.generation !== ticket.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '账本已变化，原操作须根据回执核对，不能再次提交。', { outcome: 'unknown', operationId: ticket.id });
    receipt = await pool.call('queryMutationReceipt', [ticket], { context: { system: true }, actorKey: 'system:receipt-recovery', expectedRevision: null });
  }
  catch (cause) {
    throw rpcError(cause?.code || 'DB_WRITER_RECOVERY_REQUIRED', cause?.message || '数据库提交回执尚未完成核对。', {
      outcome: 'unknown', operationId: ticket.id, cause
    });
  }
  if (!receipt) throw rpcError('DB_OPERATION_NOT_COMMITTED', '数据库连接已恢复，本次操作未提交，请重新确认后操作。', { outcome: 'not-committed', operationId: ticket.id });
  if (receipt.fingerprint !== ticket.fingerprint) throw rpcError('DB_RPC_IDEMPOTENCY_CONFLICT', '操作内容与提交回执不一致。', { outcome: 'unknown', operationId: ticket.id });
  if (receipt.error) throw deserializeError({ ...receipt.error, ...receipt.identity, outcome: 'committed', operationId: ticket.id });
  return { result: receipt.result, ...receipt.identity, committed: true, replayed: true, recovered: true, operationId: ticket.id };
}

async function refreshCommittedState(envelope) {
  return performanceTrace.measureAsync('committedRuntimeRefreshMs', async () => {
  try { await refreshRuntimeState(); }
  catch (error) {
    // A failed follow-up read cannot turn a proved financial commit into a
    // "not committed" error. Return the original receipt and report refresh
    // trouble separately; never replay the business action.
    try { hooks.onRuntimeRefreshFailure?.({ operationId: envelope.operationId, outcome: 'committed', error }); } catch {}
    if (pool?.status().state === 'failed') {
      try { await recoverPoolConnections(pool); await refreshRuntimeState(); }
      catch (recoveryError) { try { hooks.onRuntimeRefreshFailure?.({ operationId: envelope.operationId, outcome: 'committed', error: recoveryError }); } catch {} }
    }
  }
  });
}

async function closeStoreWorkers(options = {}) {
  workerStopRequested = true;
  workerCloseEpoch += 1;
  return drainStoreWorkers(options);
}

async function drainStoreWorkers(options = {}) {
  enabled = false;
  allowStartupDirect = false;
  if (!pool) return { closed: true, acknowledged: [] };
  return pool.close(options);
}

const CALLBACKS = new Set(['assertCurrent','assertContext','assertSession','assertRevision','beforeReplace','onLedgerBatch','onReportBatch','onProgress','fault']);
function transportArguments(values) {
  const guards = [], callbacks = {};
  function copy(value, key = '') {
    if (key === 'signal' && value && typeof value.addEventListener === 'function') return undefined;
    if (typeof value === 'function') {
      if (!CALLBACKS.has(key)) throw rpcError('DB_RPC_CALLBACK_UNSUPPORTED', '数据库调用含未适配的回调：' + key);
      if (key.startsWith('assert')) guards.push(value);
      else callbacks[key] = value;
      return undefined;
    }
    if (Array.isArray(value)) return value.map(item => copy(item));
    if (!value || typeof value !== 'object' || value instanceof Uint8Array) return value;
    const out = {};
    for (const [name, child] of Object.entries(value)) { const next = copy(child, name); if (next !== undefined) out[name] = next; }
    return out;
  }
  return { args: values.map(value => copy(value)), guards, callbacks };
}

function requestContext() {
  const value = checkingGuard.getStore() ? { system: true } : contexts.getStore() || { system: true };
  return { local: value, transport: { ...(value.authority ? { authority: value.authority } : { system: true }),
    ...(value.sessionGeneration ? { sessionGeneration: value.sessionGeneration } : {}),
    ...(value.ledgerEpoch !== undefined ? { ledgerEpoch: value.ledgerEpoch } : {}),
    ...(value.scopeAssertion ? { scopeAssertion: value.scopeAssertion } : {}) },
    actorKey: value.actorKey || (value.authority?.type === 'desktop' ? 'desktop:' + value.authority.userId : 'system') };
}

async function releaseSnapshotAllocation(allocation) {
  if (allocation.released) return { disposed: true };
  if (allocation.releasePromise) return allocation.releasePromise;
  allocation.releasePromise = (async () => {
    const ownerPool = allocation.pool;
    let disposed = ownerPool.status().state === 'closed';
    if (!disposed && ownerPool.status().state === 'running') {
      try {
        await ownerPool.call(allocation.kind === 'report' ? 'disposeReportReadSnapshot' : 'disposeDashboardSalesProjection', [allocation.handle], {
          context: allocation.context, actorKey: allocation.actorKey, expectedRevision: null,
          workerId: allocation.workerId, workerEpoch: allocation.workerEpoch, background: true, timeoutMs: 60000
        });
        disposed = true;
      } catch (error) {
        if (ownerPool.status().state === 'running' && !ownerPool.admissionsClosed) {
          if (error.code === 'DB_RPC_HANDLE_EXPIRED') disposed = true;
          else throw error;
        }
      }
    }
    if (!disposed) {
      if (pool === ownerPool && ownerPool.status().state === 'failed' && !exclusiveInProgress) await recoverPoolConnections(ownerPool);
      else await ownerPool.close({ timeoutMs: 60000, cancelReads: true });
      disposed = ownerPool.status().state === 'closed';
    }
    if (!disposed) throw rpcError('DB_RPC_HANDLE_EXPIRED', '报表工作线程尚未关闭，临时快照已保留。');
    if (allocation.workDirectory) reportSnapshotWork.disposeReportSnapshotDirectory(dataRoot(), allocation.workDirectory);
    allocation.released = true;
    return { disposed: true };
  })();
  try { return await allocation.releasePromise; }
  finally { if (!allocation.released) allocation.releasePromise = null; }
}

async function workerCall(method, values, callOptions = {}) {
  if (legacyMode() || (!enabled && allowStartupDirect)) return direct()[method](...values);
  // Automatic receipt recovery temporarily drains all connections. New
  // requests wait for that recovery, then pass their own current-session
  // guard before admission to the replacement pool.
  if (!enabled && recoveryPromise && !exclusiveInProgress) await recoveryPromise;
  if (!enabled) throw rpcError('DATABASE_MAINTENANCE_BUSY', '数据库正在维护或关闭，请稍后重试。', { status: 423, outcome: 'not-committed' });
  const owner = requestContext();
  const { args, guards, callbacks } = transportArguments(values);
  const snapshotKind = method === 'createReportReadSnapshot' ? 'report' : method === 'createDashboardSalesProjection' ? 'sales' : '';
  const snapshotHandle = snapshotKind ? crypto.randomUUID() : null;
  const snapshotWorkDirectory = snapshotKind === 'report'
    ? reportSnapshotWork.resolveReportSnapshotDirectory(dataRoot(), path.join(dataRoot(), '.report-snapshots', snapshotHandle)) : null;
  if (snapshotWorkDirectory) args[0] = { ...(args[0] || {}), workDirectory: snapshotWorkDirectory };
  const fileWorkDirectory = ['queryBusinessBackupFile', 'prepareBusinessBackupFile'].includes(method)
    ? path.join(dataRoot(), '.backup-work', crypto.randomUUID()) : null;
  if (fileWorkDirectory) args[0] = { ...(args[0] || {}), workDirectory: fileWorkDirectory };
  const automaticTemporary = method === 'createAutomaticDatabaseBackup'
    ? path.join(dataRoot(), 'backups', 'automatic', '.pending-' + crypto.randomUUID() + '.sqlite.tmp') : null;
  if (automaticTemporary) args[1] = { ...(args[1] || {}), temporaryPath: automaticTemporary };
  // Releasing an opaque handle grants no business access. Its original owner
  // must still be able to clean up after logout or a permission change.
  const cleanup = ['disposeReportReadSnapshot', 'disposeDashboardSalesProjection'].includes(method) && callOptions.cleanup === true;
  const guard = async () => checkingGuard.run(true, async () => {
    if (cleanup) return;
    if (!checkingGuard.getStore()?.nested) await owner.local.assertCurrent?.();
    for (const check of guards) await check();
  });
  await guard();
  const controller = new AbortController();
  const tracked = { controller, sessionGeneration: owner.local.sessionGeneration, taskId: crypto.randomUUID(), cancellable: false };
  const externalAbort = () => controller.abort(owner.local.signal?.reason);
  if (!cleanup) {
    activeRequests.add(tracked);
    owner.local.signal?.addEventListener('abort', externalAbort, { once: true });
    if (owner.local.signal?.aborted) externalAbort();
  }
  let guardRunning = false;
  const timer = setInterval(() => {
    if (guardRunning || controller.signal.aborted) return;
    guardRunning = true;
    guard().catch(error => controller.abort(error)).finally(() => { guardRunning = false; });
  }, 50);
  timer.unref?.();
  const fundsOpeningMaintenance = method === 'mutateCustomerFundsInDatabase' && args[0] === 'desktop-customer-funds-opening'
    && args[2]?.preview !== true && args[1]?.confirmed === true
    && typeof args[1]?.evidenceFingerprint === 'string' && args[1].evidenceFingerprint.length > 0;
  const background = fundsOpeningMaintenance || ['createAutomaticDatabaseBackup','createUpdateDatabaseBackup','createVerifiedOnlineDatabaseBackup',
    'createReportReadSnapshot','createDashboardSalesProjection','queryFinanceReportData','queryTodayReportData','queryTodayReportBundle','queryBusinessBackupSnapshot','queryBusinessBackupFile','prepareBusinessBackupFile','queryBusinessBackupInfo','rebuildDatabaseSummaries','checkDatabaseSummaries',
    'databaseHealthCheck','inspectDatabaseIntegrity'].includes(method)
    || (methodKind(method) === 'read' && owner.local.background === true);
  const snapshotRead = ['queryReportReadSnapshot','disposeReportReadSnapshot','queryDashboardSalesProjectionChunk','disposeDashboardSalesProjection'].includes(method);
  tracked.cancellable = fundsOpeningMaintenance || (background && methodKind(method) === 'read');
  const progress = value => {
    if (fundsOpeningMaintenance && value?.phase === 'committing') tracked.cancellable = false;
    try { (callbacks.onProgress || owner.local.onProgress)?.({ ...value, taskId: tracked.taskId, method, cancellable: !value?.completed && !value?.failed && tracked.cancellable }); } catch {}
  };
  const options = { actorKey: owner.actorKey, context: { ...owner.transport, ...(fundsOpeningMaintenance ? { fundsOpeningMaintenance: true } : {}), ...(callbacks.onLedgerBatch ? { streamLedger: true } : {}), ...(callbacks.onReportBatch ? { streamReport: true } : {}) },
    signal: controller.signal, expectedRevision: methodKind(method) === 'write' ? undefined : null, background: background || snapshotRead,
    ...(background || snapshotRead ? { timeoutMs: 4 * 60 * 60 * 1000 } : {}),
    ...(background ? { onProgress: progress } : {}),
    ...(background && methodKind(method) === 'read' ? { workerId: 'reader:1' } : {}),
    ...(callbacks.onLedgerBatch || callbacks.onReportBatch ? { onChunk: async value => {
      await guard();
      if (value?.kind === 'today-report' && callbacks.onReportBatch && Array.isArray(value.batch?.rows)) {
        await callbacks.onReportBatch(value.batch); return;
      }
      if (value?.kind !== 'ledger' || !Array.isArray(value.rows)) throw rpcError('DB_RPC_CHUNK_INVALID', '数据库导出批次格式无效。');
      if (!callbacks.onLedgerBatch) throw rpcError('DB_RPC_CHUNK_INVALID', '数据库导出批次类型不匹配。');
      await callbacks.onLedgerBatch(value.rows, value.progress);
    } } : {}),
    ...callOptions };
  const requestPool = pool;
  const snapshotWorker = snapshotKind ? requestPool.status().workers.find(worker => worker.role + ':' + worker.index === options.workerId) : null;
  const snapshotAllocation = snapshotKind ? { pool: requestPool, kind: snapshotKind, handle: snapshotHandle, workDirectory: snapshotWorkDirectory,
    context: owner.transport, actorKey: owner.actorKey, workerId: options.workerId, workerEpoch: snapshotWorker?.epoch, released: false } : null;
  if (snapshotAllocation) {
    options.workerEpoch = snapshotAllocation.workerEpoch;
    options.context = { ...options.context, snapshotHandle };
  }
  const ticket = methodKind(method) === 'write' ? {
    id: crypto.randomUUID(), method, actorKey: owner.actorKey, generation: requestPool.status().identity.generation,
    fingerprint: operationFingerprint(method, args, owner.actorKey, requestPool.status().identity.generation), appVersion: app.getVersion()
  } : null;
  let envelope, handedOff = false, requestFailure;
  try {
    if (background) progress({ phase: 'queued' });
    if (ticket) {
      try { operationJournal().prepare(ticket); }
      catch (error) { error.outcome = 'not-committed'; throw error; }
      options.operationId = ticket.id;
    }
    try { envelope = await requestPool.request(method, args, options); }
    catch (error) {
      if (ticket && error.outcome === 'unknown') envelope = await recoverWriteOutcome(requestPool, ticket);
      else {
        if (ticket && (error.outcome === 'not-committed' || error.outcome === 'committed')) finishOperationTicket(ticket, error.outcome);
        throw error;
      }
    }
    if (ticket) finishOperationTicket(ticket, envelope.committed ? 'committed' : 'not-committed');
    clearInterval(timer);
    try { await guard(); }
    catch (error) {
      if (envelope.committed) {
        error.outcome = 'committed'; error.operationId = envelope.operationId;
        await refreshCommittedState(envelope); hooks.onUndeliveredCommit?.(envelope);
      }
      throw error;
    }
    if (envelope.committed) await refreshCommittedState(envelope);
    if (background) progress({ phase: 'completed', completed: true, cancellable: false });
    if (snapshotAllocation) envelope.disposeSnapshot = () => releaseSnapshotAllocation(snapshotAllocation);
    handedOff = true;
    return callOptions.envelope === true ? envelope : envelope.result;
  } catch (error) {
    requestFailure = error;
    if (background) progress({ phase: 'failed', failed: true, message: error.message, cancellable: false });
    if (methodKind(method) === 'read' && requestPool.status().state === 'failed' && !exclusiveInProgress) {
      try { await recoverPoolConnections(requestPool); }
      catch (recoveryError) { try { hooks.onRuntimeRefreshFailure?.({ operationId: tracked.taskId, outcome: 'not-committed', error: recoveryError }); } catch {} }
    }
    throw error;
  } finally {
    clearInterval(timer);
    activeRequests.delete(tracked);
    owner.local.signal?.removeEventListener('abort', externalAbort);
    if (snapshotAllocation && !handedOff) {
      try { await releaseSnapshotAllocation(snapshotAllocation); }
      catch (error) { try { hooks.onReceiptCleanupFailure?.({ operationId: tracked.taskId, outcome: 'not-delivered', error }); } catch {} }
    }
    if ((fileWorkDirectory || automaticTemporary) && !handedOff) {
      // The main process allocated this exact private directory before dispatch.
      // Wait until a cancelled reader has stopped using it, including forced
      // worker exit, then reclaim an export that no caller ever received.
      try {
        await requestPool.drain();
        if (requestPool.status().state === 'failed') await recoverPoolConnections(requestPool);
        if (fileWorkDirectory) direct().disposeBusinessBackupWork({ workDirectory: fileWorkDirectory });
        if (automaticTemporary) direct().discardAutomaticBackupTemporary(automaticTemporary, { code: requestFailure?.code, message: requestFailure?.message });
      } catch (error) { try { hooks.onReceiptCleanupFailure?.({ operationId: tracked.taskId, outcome: 'not-delivered', error }); } catch {} }
    }
  }
}

async function refreshRuntimeState() {
  if (!enabled || !hooks.onRuntimeState) return;
  const state = await pool.call('queryRuntimeState', [], { context: { system: true }, actorKey: 'system', expectedRevision: null });
  hooks.onRuntimeState(state);
}

async function createReportReadSnapshot(options = {}) {
  if (legacyMode() || (!enabled && allowStartupDirect)) return direct().createReportReadSnapshot(options);
  const envelope = await workerCall('createReportReadSnapshot', [options], { envelope: true, workerId: 'reader:1' });
  const identity = { workerId: envelope.workerId, workerEpoch: envelope.workerEpoch };
  const handle = envelope.result.handle;
  const owner = contexts.getStore();
  return { amountFormatVersion: envelope.result.amountFormatVersion, currencyCode: envelope.result.currencyCode,
    query: (kind, query) => withStoreRequestContext(owner, () => workerCall('queryReportReadSnapshot', [handle, kind, query], identity)),
    dispose: envelope.disposeSnapshot };
}

async function createDashboardSalesProjection(options = {}) {
  if (legacyMode() || (!enabled && allowStartupDirect)) return direct().createDashboardSalesProjection(options);
  const envelope = await workerCall('createDashboardSalesProjection', [options], { envelope: true, workerId: 'reader:1' });
  const identity = { workerId: envelope.workerId, workerEpoch: envelope.workerEpoch };
  const owner = contexts.getStore(), handle = envelope.result.handle;
  return { manifest: envelope.result.manifest,
    readChunk: (key, index) => withStoreRequestContext(owner, () => workerCall('queryDashboardSalesProjectionChunk', [handle, key, index], identity)),
    close: envelope.disposeSnapshot };
}

const api = {};
for (const [name, kind] of Object.entries(METHODS)) {
  if (kind === 'exclusive') api[name] = async (...args) => {
    if (legacyMode() || (!enabled && allowStartupDirect)) return direct()[name](...args);
    if (name === 'saveState' && (process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES !== '1' || args[1]?.fixtureReset !== true)) {
      throw rpcError('FULL_STATE_SAVE_FORBIDDEN', '运行中的账本只允许业务动作写入；完整状态重置仅供隔离测试。', { status: 403 });
    }
    if (exclusiveInProgress) throw rpcError('DATABASE_MAINTENANCE_BUSY', '已有数据库维护任务正在进行。', { status: 423 });
    const owner = requestContext(), transported = transportArguments(args);
    const captureDirectory = name === 'captureMoneyMigrationSource' ? path.join(dataRoot(), '.backup-work', crypto.randomUUID()) : null;
    if (captureDirectory) transported.args[0] = { ...(transported.args[0] || {}), workDirectory: captureDirectory };
    const taskId = crypto.randomUUID(), controller = new AbortController();
    const tracked = { taskId, controller, sessionGeneration: owner.local.sessionGeneration, cancellable: true };
    const notifyProgress = value => {
      try { (transported.callbacks.onProgress || owner.local.onProgress || hooks.onMaintenanceProgress)?.({ ...value, taskId, method: name, cancellable: !value?.completed && !value?.failed && tracked.cancellable }); } catch {}
    };
    let maintenanceContinuation = null;
    const guard = async () => {
      controller.signal.throwIfAborted();
      if (maintenanceContinuation) await owner.local.assertMaintenanceCurrent(maintenanceContinuation, admission);
      else await owner.local.assertCurrent?.();
      for (const check of transported.guards) await check();
      owner.local.signal?.throwIfAborted();
    };
    await guard(); exclusiveInProgress = true;
    activeRequests.add(tracked);
    const sourceGeneration = pool.status().identity?.generation;
    const admission = { taskId, method: name, sourceGeneration, actorKey: owner.actorKey, contextToken: owner.local.maintenanceContextToken };
    const operation = ['importStateAndAiSnapshot','importBusinessBackupFile'].includes(name) ? {
      id: taskId, method: name, actorKey: owner.actorKey, sourceGeneration,
      fingerprint: operationFingerprint(name, transported.args, owner.actorKey, sourceGeneration)
    } : null;
    const ticket = operation ? { ...operation, generation: operation.sourceGeneration, appVersion: app.getVersion() } : null;
    let drained = false, result, failure, completed = false, replacing = false, resumeEpoch = null;
    try {
      notifyProgress({ phase: 'waiting-for-database' });
      const closeRequest = closeStoreWorkers({ timeoutMs: 60000, cancelReads: true });
      resumeEpoch = workerCloseEpoch;
      const closed = await closeRequest;
      drained = true;
      if (closed.unknownOperations?.length) {
        await startStoreWorkers(resumeEpoch);
        const receiptCloseRequest = closeStoreWorkers({ timeoutMs: 60000, cancelReads: true });
        resumeEpoch = workerCloseEpoch;
        await receiptCloseRequest;
      }
      await guard();
      if (ticket) operationJournal().prepare(ticket);
      result = await require('./maintenance-worker').runStoreMaintenanceTask({
        method: name, args: transported.args, environment: workerEnvironment(), context: owner.transport,
        operation, assertCurrent: guard, beforeReplace: async () => {
          await guard();
          const proof = await transported.callbacks.beforeReplace?.(admission);
          if (owner.local.isMaintenanceContinuation?.(proof, admission)) maintenanceContinuation = proof;
          await guard(); replacing = true; tracked.cancellable = false;
          notifyProgress({ phase: 'committing' });
        }, onProgress: notifyProgress
      });
      completed = true;
      if (ticket) finishOperationTicket(ticket, 'committed');
    } catch (error) {
      failure = error;
      if (!failure.outcome) failure.outcome = replacing ? 'unknown' : 'not-committed';
      // A failed restart cannot prove that the old ledger is still installed.
      // Keep an unsuccessful admission ticket until startup/receipt checks do.
    } finally {
      exclusiveInProgress = false;
      activeRequests.delete(tracked);
      if (drained && !legacyMode()) {
        try { await startStoreWorkers(resumeEpoch); }
        catch (error) { if (completed) { error.outcome = 'committed'; error.operationId = taskId; error.committedResult = result; } failure ||= error; }
      }
    }
    if (failure && ticket && enabled) {
      try {
        const receipt = await pool.call('queryMaintenanceReceipt', [operation], { context: { system: true }, actorKey: 'system:maintenance-receipt', expectedRevision: null });
        if (receipt) {
          if (receipt.fingerprint !== operation.fingerprint) throw rpcError('DB_RPC_IDEMPOTENCY_CONFLICT', '维护提交回执与本机操作不一致。', { outcome:'unknown' });
          result = receipt.result; completed = true; failure = null; finishOperationTicket(ticket, 'committed');
        } else if (!completed && failure.outcome !== 'committed' && pool.status().identity.generation === sourceGeneration) {
          failure.outcome = 'not-committed'; finishOperationTicket(ticket, 'not-committed');
        }
      } catch (receiptError) { failure.cause ||= receiptError; if (!completed && failure.outcome !== 'committed') failure.outcome = 'unknown'; }
    }
    if (failure) {
      failure.operationId ||= taskId; failure.sourceGeneration = sourceGeneration;
      failure.sourceUnchanged = Boolean(enabled && pool.status().identity?.generation === sourceGeneration);
      if (completed) { failure.outcome = 'committed'; failure.committedResult = result; }
      else if (failure.outcome === 'not-committed' && !failure.sourceUnchanged) failure.outcome = 'unknown';
      if (captureDirectory) try { direct().disposeBusinessBackupWork({workDirectory:captureDirectory}); } catch (error) { try { hooks.onReceiptCleanupFailure?.({operationId:taskId,outcome:'not-delivered',error}); } catch {} }
      notifyProgress({ phase: 'failed', failed: true, message: failure.message }); throw failure;
    }
    notifyProgress({ phase: 'completed', completed: true });
    return result;
  };
  else api[name] = (...args) => workerCall(name, args);
}
api.loadState = async (...args) => {
  if (args[0] === true && enabled && !legacyMode()) {
    const closeRequest = closeStoreWorkers({ timeoutMs: 60000, cancelReads: true });
    const resumeEpoch = workerCloseEpoch;
    await closeRequest;
    let primaryFailure = null;
    try { return await direct().loadState(...args); }
    catch (error) { primaryFailure = error; throw error; }
    finally {
      try { await startStoreWorkers(resumeEpoch); }
      catch (error) { if (primaryFailure) primaryFailure.recoveryError = error; else throw error; }
    }
  }
  if (legacyMode() || (!enabled && allowStartupDirect)) return direct().loadState(...args);
  return workerCall('queryRuntimeState', []);
};
api.checkpointDatabaseForShutdown = async (...args) => {
  await closeStoreWorkers({ timeoutMs: 60000, cancelReads: true });
  if (legacyMode()) return direct().checkpointDatabaseForShutdown(...args);
  return require('./maintenance-worker').runStoreMaintenanceTask({ method: 'checkpointDatabaseForShutdown',
    args, environment: workerEnvironment(), context: { system: true }, timeoutMs: 30000 });
};
api.createReportReadSnapshot = createReportReadSnapshot;
api.createDashboardSalesProjection = createDashboardSalesProjection;
for (const name of ['capturePreparedMoneyBackup','createIsolatedLegacyRestore','reserveBusinessNo','disposeBusinessBackupWork','queryAutomaticBackupStatus']) api[name] = (...args) => direct()[name](...args);
api.getSqliteStorePath = () => path.join(dataRoot(), 'business-manager.sqlite');
api.getJsonStorePath = () => path.join(dataRoot(), 'business-manager.json');
api.databaseEngineStatus = () => {
  const driver = require('./sqlite-driver').nativeDriverStatus();
  return { preferred: 'native', ...driver, nativeUnavailableReason: driver.nativeAvailable ? '' : driver.fallbackReason,
    sqljsModulePath: path.join(__dirname, '../../vendor/sqljs/node_modules/sql.js') };
};
module.exports = { ...api, configureDesktopStore, withStoreRequestContext, withBackgroundStoreRequestContext, setStoreScopeAssertion, startStoreWorkers, closeStoreWorkers,
  refreshRuntimeState, invalidateStoreRequests, cancelStoreTask, authorityFingerprint, storeWorkerStatus: () => pool?.status() || { state: 'disabled' } };
