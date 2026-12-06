"use strict";
const crypto = require('node:crypto');

const PROTOCOL_VERSION = 1;
const READ_METHODS = [
  'loadRuntimeState', 'queryRuntimeState', 'queryRuntimeCounts', 'queryMutationScopeState', 'queryMobileAuthenticationState', 'queryMobileLoginAccounts',
  'queryRuntimeIdentity', 'queryMutationReceipt', 'queryMaintenanceReceipt', 'relationalTableCounts',
  'queryDatabaseList', 'queryDatabaseStats', 'queryDatabaseDetail', 'queryDatabaseBootstrap', 'queryInventoryExportColumns',
  'queryDashboardRevision', 'queryLedgerGeneration', 'queryCloudDashboardSnapshot', 'dashboardOutboxPending', 'createDashboardSalesProjection', 'queryDashboardSalesProjectionChunk', 'disposeDashboardSalesProjection',
  'queryCustomerDeleteBlockReason', 'queryOrderDeleteBlockReason', 'queryReturnDeleteBlockReason', 'querySalesRepDeleteBlockReason',
  'queryGoodsDeleteBlockReason', 'queryGoodsCategoryDeleteBlockReason', 'queryDictionaryItemMutationBlockReason',
  'queryAiStore', 'queryAdminRecoveryStatus', 'queryOnboardingState', 'previewBusinessNo',
  'queryTodayReportData', 'queryTodayReportBundle', 'queryFinanceReportData', 'queryFinanceBackupSnapshot', 'queryFinanceBackupCounts',
  'queryBusinessBackupSnapshot', 'queryBusinessBackupInfo', 'queryBusinessBackupFile', 'prepareBusinessBackupFile', 'databaseHealthCheck', 'inspectDatabaseSource', 'inspectDatabaseIntegrity',
  'checkDatabaseSummaries', 'queryIsolatedDatabaseList', 'createReportReadSnapshot', 'queryReportReadSnapshot', 'disposeReportReadSnapshot',
  // Online backup reads its source connection; filesystem publication is local
  // to the adapter. It must not monopolize the serial business writer.
  'createAutomaticDatabaseBackup', 'createUpdateDatabaseBackup', 'createVerifiedOnlineDatabaseBackup'
];
const WRITE_METHODS = [
  'loadState', 'saveCompatibilitySnapshot', 'persistStartupSecurityInDatabase',
  'mutateOrderPaymentInDatabase', 'mutateDesktopOrderCreateInDatabase', 'mutateDesktopOrderSaveInDatabase', 'mutateOrderPricingInDatabase',
  'mutateDesktopOrderDeleteInDatabase', 'mutateDesktopOrderRestoreInDatabase', 'mutateMobileOrderCreateInDatabase', 'mutateMobileOrderDeleteInDatabase',
  'mutateActionInDatabase', 'mutateFinanceInDatabase', 'mutateCustomerFundsInDatabase', 'mutateCustomerCommissionInDatabase', 'mutateHistoryRepairInDatabase', 'queryDatabaseListForWrite',
  'mutateAiStore', 'dashboardOutboxMarkSent', 'dashboardOutboxRecordFailure', 'appendSecurityAuditEventInDatabase',
  'setupInitialAdminSecurityInDatabase', 'recoverAdminPasswordInDatabase', 'updateAdminRecoveryInDatabase', 'regenerateAdminRecoveryCodeInDatabase',
  'clearAdminRecoveryRecordsInDatabase', 'markOnboardingCompletedForExistingInstallation', 'rebuildDatabaseSummaries'
];
const EXCLUSIVE_METHODS = ['saveState', 'restoreDatabaseFileFromBackup', 'importStateAndAiSnapshot', 'importBusinessBackupFile', 'captureMoneyMigrationSource', 'checkpointDatabaseForShutdown'];
const METHODS = Object.freeze(Object.fromEntries([
  ...READ_METHODS.map(name => [name, 'read']), ...WRITE_METHODS.map(name => [name, 'write']), ...EXCLUSIVE_METHODS.map(name => [name, 'exclusive'])
]));

function rpcError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}
function methodKind(method) {
  if (typeof method !== 'string' || !Object.hasOwn(METHODS, method)) throw rpcError('DB_RPC_METHOD_FORBIDDEN', '不支持的数据库工作线程方法。', { status: 400 });
  return METHODS[method];
}

// Validate before structuredClone/postMessage. Functions, DB handles, proxies and
// AsyncLocalStorage scopes are never part of the transport contract.
function validateData(value, { maxBytes = 32 * 1024 * 1024, maxDepth = 64, maxNodes = 500000 } = {}) {
  let bytes = 0, nodes = 0;
  const seen = new Set();
  const visit = (entry, depth) => {
    if (++nodes > maxNodes || depth > maxDepth) throw rpcError('DB_RPC_PAYLOAD_LIMIT', '数据库请求结构过大。', { status: 413 });
    if (entry === null || entry === undefined) bytes += 4;
    else if (typeof entry === 'string') bytes += Buffer.byteLength(entry, 'utf8') + 4;
    else if (typeof entry === 'boolean') bytes += 5;
    else if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) throw rpcError('DB_RPC_DATA_INVALID', '数据库请求包含非有限数值。', { status: 400 });
      bytes += 16;
    } else if (typeof entry === 'bigint') bytes += entry.toString().length + 8;
    else if (typeof entry === 'object') {
      if (seen.has(entry)) throw rpcError('DB_RPC_DATA_INVALID', '数据库请求不能包含循环引用。', { status: 400 });
      seen.add(entry);
      if (entry instanceof Uint8Array || entry instanceof ArrayBuffer) bytes += entry.byteLength;
      else {
        const prototype = Object.getPrototypeOf(entry);
        if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) throw rpcError('DB_RPC_DATA_INVALID', '数据库请求只能使用普通数据对象。', { status: 400 });
        for (const key of Reflect.ownKeys(entry)) {
          if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key)) throw rpcError('DB_RPC_DATA_INVALID', '数据库请求字段无效。', { status: 400 });
          if (Array.isArray(entry) && key !== 'length' && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= entry.length)) throw rpcError('DB_RPC_DATA_INVALID', '数据库数组不能携带额外字段。', { status: 400 });
          const descriptor = Object.getOwnPropertyDescriptor(entry, key);
          if (!Object.hasOwn(descriptor, 'value')) throw rpcError('DB_RPC_DATA_INVALID', '数据库请求不能包含访问器。', { status: 400 });
          bytes += Buffer.byteLength(key, 'utf8') + 4;
          visit(descriptor.value, depth + 1);
        }
      }
      seen.delete(entry);
    } else throw rpcError('DB_RPC_DATA_INVALID', '数据库请求不能包含函数或句柄。', { status: 400 });
    if (bytes > maxBytes) throw rpcError('DB_RPC_PAYLOAD_LIMIT', '数据库请求超过传输上限。', { status: 413 });
  };
  visit(value, 0);
  return bytes;
}
function canonical(value) {
  if (value === undefined) return ['undefined'];
  if (typeof value === 'bigint') return ['bigint', value.toString()];
  if (value instanceof Uint8Array) return ['bytes', Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')];
  if (value instanceof ArrayBuffer) return ['bytes', Buffer.from(value).toString('base64')];
  if (Array.isArray(value)) return ['array', value.map(canonical)];
  if (value && typeof value === 'object') return ['object', Object.keys(value).sort().map(key => [key, canonical(value[key])])];
  return [typeof value, value];
}
function operationFingerprint(method, args, actorKey, generation) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical([method, args, actorKey, generation]))).digest('hex');
}
function validateIdentity(value) {
  if (!value || typeof value.generation !== 'string' || !value.generation || value.generation.length > 200
      || !Number.isSafeInteger(value.revision) || value.revision < 0) throw rpcError('DB_RPC_IDENTITY_INVALID', '数据库代次或持久版本无效。');
  return { generation: value.generation, revision: value.revision };
}
function checkIdentity(actual, expected, kind) {
  actual = validateIdentity(actual);
  if (expected.generation !== undefined && actual.generation !== expected.generation) throw rpcError('DB_LEDGER_GENERATION_CHANGED', '账本已替换，请刷新后重试。', { status: 409, generation: actual.generation, revision: actual.revision });
  if (expected.revision !== undefined && (kind === 'write' ? actual.revision !== expected.revision : actual.revision < expected.revision)) {
    throw rpcError('STALE_STATE_REVISION', '数据库已变化，请刷新后重试。', { status: 409, generation: actual.generation, revision: actual.revision });
  }
  return actual;
}
function serializeError(error, outcome = 'not-committed') {
  const value = { name: String(error?.name || 'Error'), code: String(error?.code || 'DB_RPC_FAILED'), message: String(error?.message || '数据库操作失败。'), outcome };
  for (const key of ['status', 'revision', 'generation', 'retryAfter', 'priceChange', 'localizedKey', 'issues', 'operationId', 'recoveryBackupPath']) {
    if (error?.[key] !== undefined) {
      try { validateData(error[key], { maxBytes: 65536 }); value[key] = error[key]; } catch {}
    }
  }
  return value;
}
function deserializeError(value) {
  return rpcError(value?.code || 'DB_RPC_FAILED', value?.message || '数据库操作失败。', { ...value });
}
module.exports = { PROTOCOL_VERSION, METHODS, methodKind, rpcError, validateData, validateIdentity, checkIdentity, operationFingerprint, serializeError, deserializeError };
