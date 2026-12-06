'use strict';
const crypto = require('node:crypto');
const { initializeStoreEnvironment } = require('./runtime-environment');
const { methodKind, rpcError } = require('./rpc-protocol');

async function createStoreWorkerAdapter({ role, environment }) {
  initializeStoreEnvironment({ ...environment, role });
  const store = require('../store');
  const snapshots = new Map();
  let closed = false;

  function ownedSnapshot(request) {
    const handle = String(request.args[0] || ''), record = snapshots.get(handle);
    const kind = request.method.includes('DashboardSalesProjection') ? 'sales' : 'report';
    if (!record || record.kind !== kind || record.actorKey !== request.actorKey || record.authority !== (request.context?.authority?.fingerprint || '')) {
      throw rpcError('DB_RPC_HANDLE_EXPIRED', '导出快照已失效或不属于此会话。');
    }
    return { handle, record };
  }

  function preparedArguments(request) {
    const args = [...request.args];
    const assertCurrent = request.assertCurrent;
    if (['mutateDesktopOrderCreateInDatabase','mutateDesktopOrderSaveInDatabase','mutateOrderPricingInDatabase'].includes(request.method)) {
      args[1] = { ...(args[1] || {}), assertRevision: assertCurrent, assertSession: assertCurrent };
    } else if (request.method === 'mutateCustomerFundsInDatabase') {
      args[2] = { ...(args[2] || {}), assertSession: assertCurrent, signal: request.signal, onProgress(value) { assertCurrent(); request.reportProgress?.(value); } };
    } else if (request.method === 'mutateAiStore') {
      args[2] = { ...(args[2] || {}), assertCurrent };
    } else if (request.method === 'queryTodayReportBundle') {
      args[0] = { ...(args[0] || {}), assertCurrent,
        ...(request.context?.streamReport ? { onReportBatch: batch => request.emitChunk({ kind: 'today-report', batch }) } : {}),
        ...(request.context?.streamLedger ? { onLedgerBatch: (rows, progress) => request.emitChunk({ kind: 'ledger', rows, progress }) } : {}) };
    } else if (request.method === 'queryFinanceReportData' && request.context?.streamLedger === true) {
      args[0] = { ...(args[0] || {}), onLedgerBatch: (rows, progress) => request.emitChunk({ kind: 'ledger', rows, progress }) };
    } else if (request.method === 'queryTodayReportData' && request.context?.streamReport === true) {
      args[0] = { ...(args[0] || {}), assertCurrent, onReportBatch: batch => request.emitChunk({ kind: 'today-report', batch }) };
    } else if (['queryBusinessBackupFile', 'prepareBusinessBackupFile'].includes(request.method)) {
      args[0] = { ...(args[0] || {}), signal: request.signal, assertCurrent,
        onProgress: value => { assertCurrent(); request.reportProgress?.(value); } };
    } else if (request.method === 'createAutomaticDatabaseBackup') {
      args[1] = { ...(args[1] || {}), signal: request.signal, assertCurrent,
        onProgress: value => { assertCurrent(); request.reportProgress?.(value); } };
    }
    return args;
  }

  async function invoke(request) {
    request.assertCurrent();
    if (['createReportReadSnapshot', 'createDashboardSalesProjection'].includes(request.method)) {
      if (snapshots.size >= 4) throw rpcError('DB_RPC_SNAPSHOT_LIMIT', '已有较多导出快照，请完成或取消后重试。');
      const kind = request.method === 'createReportReadSnapshot' ? 'report' : 'sales';
      const handle = request.context?.snapshotHandle || crypto.randomUUID();
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(handle) || snapshots.has(handle)) {
        throw rpcError('DB_RPC_HANDLE_INVALID', '报表快照编号无效或已被使用。');
      }
      const source = await store[request.method]({ ...(request.args[0] || {}), assertCurrent: request.assertCurrent });
      const snapshot = kind === 'report' ? source : { query: source.readChunk, dispose: source.close };
      try { request.assertCurrent(); }
      catch (error) {
        try { await snapshot.dispose(); } catch (cleanupError) { error.snapshotCleanupError = cleanupError.message; }
        throw error;
      }
      snapshots.set(handle, { kind, snapshot, actorKey: request.actorKey, authority: request.context?.authority?.fingerprint || '' });
      if (kind === 'sales') return { handle, manifest: source.manifest };
      return { handle, databasePath: snapshot.databasePath, amountFormatVersion: snapshot.amountFormatVersion, currencyCode: snapshot.currencyCode };
    }
    if (['queryReportReadSnapshot','disposeReportReadSnapshot','queryDashboardSalesProjectionChunk','disposeDashboardSalesProjection'].includes(request.method)) {
      const { handle, record } = ownedSnapshot(request);
      if (request.method.startsWith('dispose')) {
        await record.snapshot.dispose();
        snapshots.delete(handle);
        return { disposed: true };
      }
      return record.snapshot.query(request.args[1], record.kind === 'sales' ? request.args[2] : request.args[2] || {});
    }
    const method = request.method === 'queryDatabaseListForWrite' ? 'queryDatabaseList' : request.method;
    if (typeof store[method] !== 'function') throw rpcError('DB_RPC_METHOD_UNAVAILABLE', '数据库方法尚未接通：' + method);
    return store[method](...preparedArguments(request));
  }

  return {
    async initialize() {
      if (role === 'writer') {
        await store.loadRuntimeState();
        return store.initializeStoreWorkerControl();
      }
      return store.queryRuntimeIdentity();
    },
    identity: () => store.queryRuntimeIdentity(),
    authorize: request => ['disposeReportReadSnapshot','disposeDashboardSalesProjection'].includes(request.method)
      ? ownedSnapshot(request) : store.authorizeStoreWorkerRequest(request.context),
    lookupReceipt: request => store.queryMutationReceipt(request),
    async execute(request) {
      if (closed) throw rpcError('DB_RPC_CLOSED', '数据库工作进程已关闭。');
      if (methodKind(request.method) === 'write') return store.executeStoreWorkerOperation(request, () => invoke(request));
      // Online backup and immutable snapshot creation manage their own read
      // transactions and filesystem lifetime; they do not hold a UI snapshot open.
      if (['createAutomaticDatabaseBackup','createUpdateDatabaseBackup','createVerifiedOnlineDatabaseBackup',
        'createReportReadSnapshot','queryReportReadSnapshot','disposeReportReadSnapshot',
        'createDashboardSalesProjection','queryDashboardSalesProjectionChunk','disposeDashboardSalesProjection',
        'queryBusinessBackupFile','prepareBusinessBackupFile'].includes(request.method)) {
        const result = await invoke(request);
        request.assertCurrent();
        return { result, identity: await store.queryRuntimeIdentity(), committed: false };
      }
      return store.executeStoreWorkerRead(request, () => invoke(request));
    },
    async close() {
      if (closed) return;
      for (const record of snapshots.values()) await record.snapshot.dispose();
      snapshots.clear();
      await store.closeStoreWorkerConnections();
      closed = true;
    }
  };
}

module.exports = { createStoreWorkerAdapter };
