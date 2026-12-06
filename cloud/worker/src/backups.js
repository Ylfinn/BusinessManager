import {
  ApiError,
  accountSession,
  base64UrlDecode,
  base64UrlEncode,
  deviceForSession,
  hmacSha256,
  json,
  nowIso,
  addMs,
  parseJson,
  randomToken,
  routeMatch,
  sellerAudit,
  sellerAuditStatement,
  sellerMutationSession,
  sellerSession,
  sha256
} from "./core.js";
import { activeLicense } from "./licenses.js";
import { backupClaimUntil, recoverBackupUploadClaims, writeClaimedBackupObject } from "./backup-upload-claims.js";
import { cloudSearchTerm } from './text-search.js';

const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CHUNKS = 8192;
const LEGACY_MAX_BACKUP_ORIGINAL_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_BACKUP_ORIGINAL_BYTES = 32 * 1024 * 1024 * 1024;
const DEFAULT_MAX_BACKUP_COMPRESSION_RATIO = 100;
const RESTORE_CLAIM_MS = 10 * 60 * 1000;
const RESTORE_INSTALL_CLAIM_MS = 2 * 60 * 60 * 1000;
const MAX_RESTORE_SESSION_MS = 14 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 50;

function positiveEnvNumber(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? Math.min(numeric, maximum) : fallback;
}

function sellerBackupPageValues(url) {
  const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(10, Math.min(100, Number.parseInt(url.searchParams.get("pageSize") || "20", 10) || 20));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function maxBackupOriginalBytes(env) {
  return positiveEnvNumber(env.MAX_BACKUP_ORIGINAL_BYTES, DEFAULT_MAX_BACKUP_ORIGINAL_BYTES, DEFAULT_MAX_BACKUP_ORIGINAL_BYTES);
}

function maxBackupCompressionRatio(env) {
  return positiveEnvNumber(env.MAX_BACKUP_COMPRESSION_RATIO, DEFAULT_MAX_BACKUP_COMPRESSION_RATIO, 10000);
}

async function restoreLeaseSupported(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('restore_token') WHERE name IN ('claim_id','claim_limit_at')").first();
  return Number(row?.n) === 2;
}

export async function backupCapabilities(env) {
  const renewableRestore = await restoreLeaseSupported(env);
  return { protocolVersion: 2, maxOriginalBytes: renewableRestore ? maxBackupOriginalBytes(env) : Math.min(maxBackupOriginalBytes(env), LEGACY_MAX_BACKUP_ORIGINAL_BYTES),
    maxChunkBytes: MAX_CHUNK_BYTES, maxChunks: MAX_CHUNKS, maxCompressionRatio: maxBackupCompressionRatio(env), renewableRestore };
}

function clientBackupCapacity(request) {
  if (request.headers.get('x-business-manager-backup-protocol') !== '2') return LEGACY_MAX_BACKUP_ORIGINAL_BYTES;
  const value = Number(request.headers.get('x-business-manager-backup-max-bytes'));
  if (!Number.isSafeInteger(value) || value <= 0) throw new ApiError('BACKUP_CLIENT_CAPABILITY_INVALID', '备份客户端容量声明无效。', 400);
  return value;
}

function assertClientBackupCapacity(request, backup) {
  if (Number(backup.original_bytes) > clientBackupCapacity(request)) {
    throw new ApiError('BACKUP_CLIENT_UPGRADE_REQUIRED', '此备份超过当前软件支持的恢复大小，请升级到支持大账本恢复的版本；恢复凭据尚未使用。', 409,
      { originalBytes: Number(backup.original_bytes), legacyMaxOriginalBytes: LEGACY_MAX_BACKUP_ORIGINAL_BYTES });
  }
}

function restoreSessionBudget(originalBytes) {
  return Math.min(MAX_RESTORE_SESSION_MS, Math.max(30 * 60 * 1000,
    5 * 60 * 1000 + Math.ceil(Number(originalBytes) / (1024 * 1024)) * 1000 + RESTORE_INSTALL_CLAIM_MS));
}

const ACTIVE_RESTORE_SQL = `NOT EXISTS (SELECT 1 FROM restore_token r WHERE r.backup_id=cloud_backup.id
  AND r.used_at IS NULL AND r.completed_at IS NULL
  AND (r.claim_expires_at>? OR (r.claim_id IS NOT NULL AND r.claim_limit_at>?) OR (r.purpose='seller-package' AND r.expires_at>?)))`;

async function backupHasActiveRestore(env, backupId) {
  if (!await restoreLeaseSupported(env)) return false;
  const now = nowIso();
  return Boolean(await env.DB.prepare(`SELECT id FROM restore_token WHERE backup_id=? AND used_at IS NULL AND completed_at IS NULL
    AND (claim_expires_at>? OR (claim_id IS NOT NULL AND claim_limit_at>?) OR (purpose='seller-package' AND expires_at>?)) LIMIT 1`).bind(backupId, now, now, now).first());
}

async function downloadLease(env, backup) {
  if (!await restoreLeaseSupported(env)) return null;
  const id = crypto.randomUUID(), createdAt = nowIso(), claimLimitAt = addMs(createdAt, restoreSessionBudget(backup.original_bytes));
  const inserted = await env.DB.prepare(`INSERT INTO restore_token
    (id,account_id,backup_id,token_hash,purpose,expires_at,created_at,protocol_version,claimed_at,claim_expires_at,claim_id,claim_limit_at)
    SELECT ?,?,?,?,'customer-restore',?,?,3,?,?,?,?
    WHERE EXISTS (SELECT 1 FROM cloud_backup WHERE id=? AND deleted_at IS NULL AND cleanup_requested_at IS NULL)`)
    .bind(id, backup.account_id, backup.id, randomToken(48), claimLimitAt, createdAt, createdAt, addMs(createdAt, RESTORE_CLAIM_MS), id, claimLimitAt, backup.id).run();
  if (Number(inserted.meta?.changes || 0) !== 1) throw new ApiError('BACKUP_NOT_FOUND', '备份已进入清理流程，请刷新备份列表。', 404);
  let lastRenewedAt = Date.now(), finished = false;
  return {
    async touch() {
      if (Date.now() - lastRenewedAt < 60 * 1000) return;
      const now = nowIso(), expiresAt = new Date(Math.min(Date.parse(claimLimitAt), Date.now() + RESTORE_CLAIM_MS)).toISOString();
      const changed = await env.DB.prepare(`UPDATE restore_token SET claim_expires_at=? WHERE id=? AND claim_id=?
        AND claim_expires_at>? AND claim_limit_at>? AND used_at IS NULL`).bind(expiresAt, id, id, now, now).run();
      if (Number(changed.meta?.changes || 0) !== 1) throw new ApiError('RESTORE_CLAIM_EXPIRED', '备份下载租约已过期，请重新下载。', 409);
      lastRenewedAt = Date.now();
    },
    async finish() {
      if (finished) return;
      finished = true;
      await env.DB.prepare("DELETE FROM restore_token WHERE id=? AND claim_id=? AND purpose='customer-restore'").bind(id, id).run();
    }
  };
}

function licenseFeatures(license = {}) {
  try {
    const parsed = typeof license.features_json === "string" ? JSON.parse(license.features_json) : license.features_json;
    return new Set(Array.isArray(parsed) ? parsed.map((item) => String(item || "").trim()).filter(Boolean) : []);
  } catch (_error) {
    return new Set();
  }
}

async function backupLicense(env, accountId) {
  const license = await activeLicense(env, accountId);
  if (!licenseFeatures(license).has("backup")) {
    throw new ApiError("BACKUP_FEATURE_REQUIRED", "当前授权未包含云备份功能。", 403);
  }
  return license;
}

async function backupDeviceByInstall(env, accountId, installId) {
  const value = String(installId || "").trim();
  if (!value) throw new ApiError("INSTALL_ID_REQUIRED", "缺少当前设备安装标识。", 400);
  const [license, device] = await Promise.all([
    backupLicense(env, accountId),
    deviceForSession(env, accountId, value)
  ]);
  return { license, device };
}

async function backupDeviceById(env, accountId, deviceId) {
  const [license, device] = await Promise.all([
    backupLicense(env, accountId),
    env.DB.prepare("SELECT * FROM device WHERE id = ? AND account_id = ? AND status = 'active'").bind(deviceId, accountId).first()
  ]);
  if (!device) throw new ApiError("DEVICE_NOT_ACTIVE", "当前备份所属设备未激活。", 403);
  return { license, device };
}

async function readBodyBytes(request, maxBytes) {
  if (!request.body) throw new ApiError("BACKUP_CHUNK_SIZE_INVALID", "备份分块大小无效。", 413);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || 0);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ApiError("BACKUP_CHUNK_SIZE_INVALID", "备份分块大小无效。", 413);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  if (!total) throw new ApiError("BACKUP_CHUNK_SIZE_INVALID", "备份分块大小无效。", 413);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function validLocalDate(value) {
  const date = String(value || "").trim();
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  const day = Number(match?.[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!match || year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth[month]) {
    throw new ApiError("BACKUP_DATE_INVALID", "备份日期无效。", 400);
  }
  return date;
}

function backupPrefix(accountId, deviceId, backupId) {
  return `accounts/${accountId}/devices/${deviceId}/backups/${backupId}`;
}

async function deletePrefix(bucket, prefix) {
  let cursor;
  do {
    const result = await bucket.list({ prefix: `${String(prefix).replace(/\/+$/, "")}/`, cursor, limit: 1000 });
    const keys = result.objects.map((item) => item.key);
    if (keys.length) await bucket.delete(keys);
    cursor = result.truncated ? result.cursor : undefined;
  } while (cursor);
}

async function processCleanupRecord(env, cleanup) {
  try {
    if (cleanup.source_kind === 'backup' && await backupHasActiveRestore(env, cleanup.source_id)) throw new Error('An active restore still needs this backup; storage remains occupied.');
    let upload = cleanup.source_kind === "upload"
      ? await env.DB.prepare("SELECT * FROM backup_upload WHERE id=?").bind(cleanup.source_id).first() : null;
    if (upload?.status === "complete") {
      await env.DB.prepare("UPDATE backup_object_cleanup SET completed_at=?,last_error='' WHERE id=?").bind(nowIso(),cleanup.id).run();
      return true;
    }
    if (cleanup.source_kind === "upload" && !upload) {
      const committed=await env.DB.prepare("SELECT id FROM cloud_backup WHERE id=? AND deleted_at IS NULL").bind(cleanup.source_id).first();
      if (committed) {
        await env.DB.prepare("UPDATE backup_object_cleanup SET completed_at=?,last_error='' WHERE id=?").bind(nowIso(),cleanup.id).run();
        return true;
      }
      if (!Number(cleanup.retained_bytes || 0)) {
        let cursor,retainedBytes=0;
        do {
          const page=await env.BACKUPS.list({prefix:`${String(cleanup.object_prefix).replace(/\/+$/, "")}/`,cursor,limit:1000});
          retainedBytes+=page.objects.reduce((sum,object)=>sum+Number(object.size || 0),0);
          cursor=page.truncated?page.cursor:undefined;
        } while(cursor);
        await env.DB.batch([
          env.DB.prepare("UPDATE backup_object_cleanup SET retained_bytes=? WHERE id=? AND retained_bytes=0 AND completed_at IS NULL").bind(retainedBytes,cleanup.id),
          env.DB.prepare("UPDATE account_backup_usage SET reserved_bytes=reserved_bytes+? WHERE account_id=? AND changes()=1").bind(retainedBytes,cleanup.account_id)
        ]);
        cleanup={...cleanup,retained_bytes:Number(await env.DB.prepare("SELECT retained_bytes FROM backup_object_cleanup WHERE id=?").bind(cleanup.id).first("retained_bytes") || 0)};
      }
    }
    if (upload) upload = await recoverBackupUploadClaims(env,upload);
    if (upload && (Number(upload.inflight_writes || 0) > 0 || upload.completion_claim)) {
      throw new Error("Backup writes are still completing; storage remains reserved.");
    }
    await deletePrefix(env.BACKUPS, cleanup.object_prefix);
    const completedAt = nowIso();
    const statements = [
      env.DB.prepare("UPDATE backup_object_cleanup SET completed_at = ?, last_error = '' WHERE id = ? AND completed_at IS NULL")
        .bind(completedAt, cleanup.id),
      env.DB.prepare("UPDATE account_backup_usage SET reserved_bytes=MAX(0,reserved_bytes-?) WHERE account_id=? AND changes()=1")
        .bind(Number(cleanup.retained_bytes || 0),cleanup.account_id)
    ];
    if (cleanup.source_kind === "backup") {
      statements.push(env.DB.prepare(`UPDATE cloud_backup SET health_status = 'deleted', deleted_at = ?
        WHERE id = ? AND cleanup_requested_at IS NOT NULL AND deleted_at IS NULL`).bind(completedAt, cleanup.source_id));
    } else {
      statements.push(env.DB.prepare(`DELETE FROM backup_upload WHERE id=? AND cleanup_requested_at IS NOT NULL
        AND status <> 'complete' AND inflight_writes=0 AND completion_claim IS NULL`).bind(cleanup.source_id));
    }
    await env.DB.batch(statements);
    return true;
  } catch (error) {
    const attempts = Number(cleanup.attempts || 0) + 1;
    const retryMs = Math.min(24 * 60 * 60 * 1000, 30 * 1000 * (2 ** Math.min(attempts - 1, 10)));
    await env.DB.prepare(`UPDATE backup_object_cleanup SET attempts = ?, next_attempt_at = ?, last_error = ?
      WHERE id = ? AND completed_at IS NULL`).bind(
      attempts,
      new Date(Date.now() + retryMs).toISOString(),
      String(error?.message || error).slice(0, 1000),
      cleanup.id
    ).run();
    return false;
  }
}

async function processCleanupQueue(env, ids = null) {
  let rows;
  if (Array.isArray(ids) && ids.length) {
    const placeholders = ids.map(() => "?").join(", ");
    rows = (await env.DB.prepare(`SELECT * FROM backup_object_cleanup
      WHERE completed_at IS NULL AND id IN (${placeholders}) ORDER BY created_at LIMIT ?`)
      .bind(...ids, CLEANUP_BATCH_SIZE).all()).results || [];
  } else {
    rows = (await env.DB.prepare(`SELECT * FROM backup_object_cleanup
      WHERE completed_at IS NULL AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?`)
      .bind(nowIso(), CLEANUP_BATCH_SIZE).all()).results || [];
  }
  for (const row of rows) await processCleanupRecord(env, row);
  return rows.length;
}

async function queueUploadCleanup(env, upload) {
  const requestedAt = nowIso();
  const queueId = crypto.randomUUID();
  const statement = env.DB.prepare(`INSERT INTO backup_object_cleanup
    (id, object_prefix, source_kind, source_id, account_id, attempts, next_attempt_at, last_error, created_at, completed_at)
    VALUES (?, ?, 'upload', ?, ?, 0, ?, '', ?, NULL)
    ON CONFLICT(object_prefix) DO UPDATE SET next_attempt_at = excluded.next_attempt_at, last_error = '', completed_at = NULL`)
    .bind(queueId, upload.object_prefix, upload.id, upload.account_id, requestedAt, requestedAt);
  await env.DB.batch([
    statement,
    env.DB.prepare("UPDATE backup_upload SET cleanup_requested_at=? WHERE id=? AND status <> 'complete'").bind(requestedAt, upload.id)
  ]);
  const queued = await env.DB.prepare("SELECT id FROM backup_object_cleanup WHERE object_prefix=?").bind(upload.object_prefix).first();
  await processCleanupQueue(env, [queued?.id || queueId]);
  return !await env.DB.prepare("SELECT id FROM backup_upload WHERE id=?").bind(upload.id).first();
}

async function queueBackupCleanup(env, backup) {
  const requestedAt = nowIso();
  const queueId = crypto.randomUUID();
  const leaseSchemaSupported = await restoreLeaseSupported(env);
  await env.DB.batch([
    env.DB.prepare(`UPDATE cloud_backup SET cleanup_requested_at = ?
      WHERE id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL ${leaseSchemaSupported ? 'AND ' + ACTIVE_RESTORE_SQL : ''}`)
      .bind(requestedAt, backup.id, ...(leaseSchemaSupported ? [requestedAt, requestedAt, requestedAt] : [])),
    env.DB.prepare(`INSERT INTO backup_object_cleanup
      (id, object_prefix, source_kind, source_id, account_id, attempts, next_attempt_at, last_error, created_at, completed_at)
      SELECT ?, ?, 'backup', ?, ?, 0, ?, '', ?, NULL
      WHERE EXISTS (SELECT 1 FROM cloud_backup WHERE id=? AND cleanup_requested_at=?)
      ON CONFLICT(object_prefix) DO UPDATE SET next_attempt_at = excluded.next_attempt_at, last_error = '', completed_at = NULL`)
      .bind(queueId, backup.object_prefix, backup.id, backup.account_id, requestedAt, requestedAt, backup.id, requestedAt)
  ]);
  await processCleanupQueue(env, [queueId]);
}

function monthKey(date) {
  return String(date).slice(0, 7);
}

function weekKey(dateValue) {
  const date = new Date(`${String(dateValue).slice(0, 10)}T00:00:00Z`);
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
  return `${date.getUTCFullYear()}-${String(week).padStart(2, "0")}`;
}

async function retentionDeletes(env, accountId = null) {
  const generationColumn = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('cloud_backup') WHERE name='ledger_generation'").first())?.n) === 1;
  const fields = `id,account_id,device_id,local_date,created_at,object_prefix,${generationColumn ? 'ledger_generation' : "'' AS ledger_generation"}`;
  const query = accountId
    ? env.DB.prepare(`SELECT ${fields} FROM cloud_backup WHERE account_id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL ORDER BY device_id, created_at DESC`).bind(accountId)
    : env.DB.prepare(`SELECT ${fields} FROM cloud_backup WHERE deleted_at IS NULL AND cleanup_requested_at IS NULL ORDER BY account_id, device_id, created_at DESC`);
  const rows = (await query.all()).results || [];
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.account_id}:${row.device_id}:${row.ledger_generation || ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const now = Date.now();
  const deletions = [];
  for (const group of groups.values()) {
    const keptWeeks = new Set();
    const keptMonths = new Set();
    group.forEach((row, index) => {
      if (index === 0) return;
      const ageDays = Math.floor((now - new Date(`${row.local_date}T00:00:00Z`).getTime()) / 86400000);
      if (ageDays <= 6) return;
      if (ageDays <= 34) {
        const key = weekKey(row.local_date);
        if (!keptWeeks.has(key) && keptWeeks.size < 4) {
          keptWeeks.add(key);
          return;
        }
      } else if (ageDays <= 220) {
        const key = monthKey(row.local_date);
        if (!keptMonths.has(key) && keptMonths.size < 6) {
          keptMonths.add(key);
          return;
        }
      }
      deletions.push(row);
    });
  }
  for (const row of deletions) {
    await queueBackupCleanup(env, row);
  }
  return deletions.length;
}

async function storageUsage(env, accountId) {
  const row = await env.DB.prepare(`SELECT committed_bytes, reserved_bytes
    FROM account_backup_usage WHERE account_id = ?`).bind(accountId).first();
  const committedBytes = Number(row?.committed_bytes || 0);
  const reservedBytes = Number(row?.reserved_bytes || 0);
  return { committedBytes, reservedBytes, occupiedBytes: committedBytes + reservedBytes, usedBytes: committedBytes };
}

async function beginUpload(request, env) {
  const session = await accountSession(request, env);
  const body = await parseJson(request, 64 * 1024);
  const { license, device } = await backupDeviceByInstall(env, session.account_id, body.installId);
  const localDate = validLocalDate(body.localDate);
  const ledgerGeneration = String(body.ledgerGeneration || "");
  if (ledgerGeneration && !/^[a-f0-9-]{36}$/i.test(ledgerGeneration)) throw new ApiError("BACKUP_GENERATION_INVALID", "备份账本代次无效。", 400);
  const originalBytes = Number(body.originalBytes);
  const expectedBytes = Number(body.expectedBytes);
  const chunkCount = Number(body.chunkCount);
  if (!Number.isSafeInteger(originalBytes) || originalBytes <= 0
    || !Number.isSafeInteger(expectedBytes) || expectedBytes <= 0
    || !Number.isSafeInteger(chunkCount) || chunkCount <= 0 || chunkCount > MAX_CHUNKS) {
    throw new ApiError("BACKUP_SIZE_INVALID", "备份大小或分块数量无效。", 400);
  }
  const originalLimit = maxBackupOriginalBytes(env);
  const ratioLimit = maxBackupCompressionRatio(env);
  if (originalBytes > originalLimit || originalBytes / expectedBytes > ratioLimit) {
    throw new ApiError("BACKUP_SIZE_LIMIT_EXCEEDED", "备份明文大小或压缩比例超过安全限制。", 413, {
      maxOriginalBytes: originalLimit,
      maxCompressionRatio: ratioLimit
    });
  }
  if (originalBytes > LEGACY_MAX_BACKUP_ORIGINAL_BYTES && !await restoreLeaseSupported(env)) {
    throw new ApiError('BACKUP_SERVICE_UPGRADE_REQUIRED', '云端尚未完成大账本恢复结构升级，请稍后重试。', 409);
  }
  const wrappedKey = String(body.wrappedKey || "").trim();
  const keyVersion = String(body.keyVersion || "").trim();
  if (!/^[A-Za-z0-9_-]{64,2048}$/.test(wrappedKey) || keyVersion !== String(env.BACKUP_KEY_ID || "backup-v1")) {
    throw new ApiError("BACKUP_KEY_INVALID", "备份密钥包装数据无效。", 400);
  }
  const existing = await env.DB.prepare(`SELECT * FROM backup_upload
    WHERE account_id = ? AND device_id = ? AND local_date = ? AND ledger_generation=?`).bind(session.account_id, device.id, localDate, ledgerGeneration).first();
  const quota = Number(license.cloud_quota_bytes || env.DEFAULT_CLOUD_QUOTA_BYTES || 524288000);
  if (existing?.status === "complete") {
    return json({ ok: true, uploadId: existing.id, ledgerGeneration, duplicate: true, status: existing.status, ...(await storageUsage(env, session.account_id)), quotaBytes: quota });
  }
  if (existing) {
    const unexpired = existing.status === "uploading" && !existing.cleanup_requested_at && new Date(existing.expires_at).getTime() > Date.now();
    const sameAttempt = existing.wrapped_key === wrappedKey
      && Number(existing.expected_bytes) === expectedBytes
      && Number(existing.chunk_count) === chunkCount;
    if (unexpired && sameAttempt) {
      return json({ ok: true, uploadId: existing.id, ledgerGeneration, duplicate: true, status: existing.status, ...(await storageUsage(env, session.account_id)), quotaBytes: quota });
    }
    if (!await queueUploadCleanup(env, existing)) throw new ApiError("BACKUP_CLEANUP_PENDING", "上次上传仍在清理，占用将在对象删除确认后释放，请稍后重试。", 409);
  }
  const legacy = (await env.DB.prepare(`SELECT * FROM backup_upload WHERE account_id=? AND status='uploading'
    AND chunk_tracking_version=1 LIMIT ?`).bind(session.account_id,CLEANUP_BATCH_SIZE).all()).results || [];
  for (const previous of legacy) {
    try { await adoptLegacyUpload(env,previous); }
    catch (error) {
      if (error.code !== "BACKUP_SIZE_LIMIT_EXCEEDED" && !previous.cleanup_requested_at) throw error;
      if (!await queueUploadCleanup(env,previous)) throw new ApiError("BACKUP_CLEANUP_PENDING","旧上传占用尚未清理，请稍后重试。",409);
    }
  }
  if (await env.DB.prepare("SELECT id FROM backup_upload WHERE account_id=? AND status='uploading' AND chunk_tracking_version=1 LIMIT 1").bind(session.account_id).first()) {
    throw new ApiError("BACKUP_CLEANUP_PENDING","正在分批核对旧上传空间，请稍后重试。",409);
  }
  const unknownCleanup=(await env.DB.prepare(`SELECT c.id FROM backup_object_cleanup c LEFT JOIN backup_upload u ON u.id=c.source_id
    WHERE c.account_id=? AND c.source_kind='upload' AND c.completed_at IS NULL AND c.retained_bytes=0 AND u.id IS NULL LIMIT ?`)
    .bind(session.account_id,CLEANUP_BATCH_SIZE).all()).results || [];
  if (unknownCleanup.length) {
    await processCleanupQueue(env,unknownCleanup.map(row=>row.id));
    const pending=await env.DB.prepare(`SELECT c.id FROM backup_object_cleanup c LEFT JOIN backup_upload u ON u.id=c.source_id
      WHERE c.account_id=? AND c.source_kind='upload' AND c.completed_at IS NULL AND c.retained_bytes=0 AND u.id IS NULL LIMIT 1`).bind(session.account_id).first();
    if (pending) throw new ApiError("BACKUP_CLEANUP_PENDING","历史上传占用尚未核对，清理完成后可继续备份。",409);
  }
  await retentionDeletes(env, session.account_id);
  const uploadId = crypto.randomUUID();
  const prefix = backupPrefix(session.account_id, device.id, uploadId);
  const createdAt = nowIso();
  try {
    await env.DB.prepare(`INSERT INTO backup_upload
      (id, account_id, device_id, local_date, ledger_generation, app_version, schema_version, original_bytes, expected_bytes,
       chunk_count, wrapped_key, key_version, object_prefix, status, created_at, expires_at, chunk_tracking_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, 2)`)
      .bind(uploadId, session.account_id, device.id, localDate, ledgerGeneration, String(body.appVersion || "").slice(0, 40), Number(body.schemaVersion || 0),
        originalBytes, expectedBytes, chunkCount, wrappedKey, keyVersion, prefix, createdAt,
        new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()).run();
  } catch (error) {
    if (String(error?.message || error).includes("CLOUD_QUOTA_EXCEEDED")) {
      const usage = await storageUsage(env, session.account_id);
      throw new ApiError("CLOUD_QUOTA_EXCEEDED", "云备份空间不足，请清理旧备份或升级卡密套餐。", 409, { ...usage, quotaBytes: quota });
    }
    throw error;
  }
  return json({ ok: true, uploadId, ledgerGeneration, chunkCount, maxChunkBytes: MAX_CHUNK_BYTES, ...(await storageUsage(env, session.account_id)), quotaBytes: quota }, 201);
}

async function adoptLegacyUpload(env, upload) {
  if (Number(upload.chunk_tracking_version) === 2) return;
  const claim = `adopt:${crypto.randomUUID()}`;
  await recoverBackupUploadClaims(env,upload);
  const acquired = await env.DB.prepare(`UPDATE backup_upload SET completion_claim=?,completion_claim_until=? WHERE id=?
    AND chunk_tracking_version=1 AND completion_claim IS NULL AND cleanup_requested_at IS NULL AND inflight_writes=0`)
    .bind(claim, backupClaimUntil(), upload.id).run();
  if (Number(acquired.meta?.changes || 0) !== 1) throw new ApiError("BACKUP_UPLOAD_BUSY", "备份会话正在核对，请稍后用相同内容重试。", 409);
  try {
    let cursor, total = 0, count = 0;
    do {
      const page = await env.BACKUPS.list({ prefix: `${upload.object_prefix}/chunks/`, cursor, include: ["customMetadata"] });
      for (const object of page.objects) {
        const index = Number(object.key.match(/\/(\d+)\.bin$/)?.[1]);
        const head = object.customMetadata ? object : await env.BACKUPS.head(object.key);
        if (!Number.isInteger(index) || index >= Number(upload.chunk_count) || !head?.customMetadata?.sha256) throw new ApiError("BACKUP_LEGACY_SESSION_INVALID", "旧上传对象无法核对，请重新建立上传。", 409);
        total += Number(head.size); count += 1;
        await env.DB.prepare(`INSERT OR IGNORE INTO backup_upload_chunk
          (upload_id,chunk_index,byte_size,digest,status,created_at) VALUES (?,?,?,?,'complete',?)`)
          .bind(upload.id,index,Number(head.size),head.customMetadata.sha256,nowIso()).run();
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    await env.DB.prepare("UPDATE backup_upload SET extra_reserved_bytes=?,uploaded_bytes=?,uploaded_chunks=? WHERE id=? AND completion_claim=?")
      .bind(Math.max(0,total-Number(upload.expected_bytes)),total,count,upload.id,claim).run();
    if (total > Number(upload.expected_bytes)) throw new ApiError("BACKUP_SIZE_LIMIT_EXCEEDED", "旧上传实际数据超过声明大小，请重新建立上传。", 413);
    await env.DB.prepare("UPDATE backup_upload SET chunk_tracking_version=2 WHERE id=? AND completion_claim=?").bind(upload.id,claim).run();
  } finally {
    await env.DB.prepare("UPDATE backup_upload SET completion_claim=NULL,completion_claim_until=NULL WHERE id=? AND completion_claim=?").bind(upload.id,claim).run();
  }
}

async function uploadChunk(request, env, uploadId, indexValue) {
  const session = await accountSession(request, env);
  const index = Number(indexValue);
  if (!Number.isInteger(index) || index < 0 || index >= MAX_CHUNKS) throw new ApiError("BACKUP_CHUNK_INVALID", "备份分块编号无效。", 400);
  const upload = await env.DB.prepare("SELECT * FROM backup_upload WHERE id = ? AND account_id = ?").bind(uploadId, session.account_id).first();
  if (!upload || upload.status !== "uploading" || upload.cleanup_requested_at || new Date(upload.expires_at).getTime() <= Date.now()) throw new ApiError("BACKUP_UPLOAD_EXPIRED", "备份上传已过期。", 409);
  await backupDeviceById(env, session.account_id, upload.device_id);
  if (index >= Number(upload.chunk_count)) throw new ApiError("BACKUP_CHUNK_INVALID", "备份分块编号超出范围。", 400);
  const bytes = await readBodyBytes(request, MAX_CHUNK_BYTES + 64);
  const digest = base64UrlEncode(await sha256(bytes));
  const expectedDigest = String(request.headers.get("x-backup-sha256") || "").trim();
  if (!expectedDigest || digest !== expectedDigest) throw new ApiError("BACKUP_CHUNK_HASH_MISMATCH", "备份分块校验失败。", 400);
  await adoptLegacyUpload(env, upload);
  await recoverBackupUploadClaims(env, upload);
  const key = `${upload.object_prefix}/chunks/${String(index).padStart(6, "0")}.bin`;
  try {
    await env.DB.prepare(`INSERT INTO backup_upload_chunk (upload_id,chunk_index,byte_size,digest,status,created_at)
      SELECT ?,?,?,?,'reserved',? WHERE NOT EXISTS (SELECT 1 FROM backup_upload_chunk WHERE upload_id=? AND chunk_index=?)`)
      .bind(uploadId,index,bytes.byteLength,digest,nowIso(),uploadId,index).run();
  } catch (error) {
    if (/BACKUP_SIZE_LIMIT_EXCEEDED/.test(String(error))) throw new ApiError("BACKUP_SIZE_LIMIT_EXCEEDED", "分块累计大小超过声明，未写入存储。", 413);
    if (/BACKUP_UPLOAD_EXPIRED/.test(String(error))) throw new ApiError("BACKUP_UPLOAD_EXPIRED", "上传已关闭，未写入存储。", 409);
    throw error;
  }
  const chunk = await env.DB.prepare("SELECT * FROM backup_upload_chunk WHERE upload_id=? AND chunk_index=?").bind(uploadId,index).first();
  if (!chunk || chunk.digest !== digest || Number(chunk.byte_size) !== bytes.byteLength) throw new ApiError("BACKUP_CHUNK_CONFLICT", "同一分块编号的内容不同，请新建上传会话。", 409);
  if (chunk.status === "complete") return json({ ok: true, duplicate: true, uploadId,index,bytes: bytes.byteLength,sha256:digest });
  const claim = crypto.randomUUID();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE backup_upload_chunk SET status='writing',claim_id=?,claim_until=? WHERE upload_id=? AND chunk_index=? AND status='reserved'
      AND EXISTS (SELECT 1 FROM backup_upload WHERE id=? AND status='uploading' AND cleanup_requested_at IS NULL AND completion_claim IS NULL)`)
      .bind(claim,backupClaimUntil(),uploadId,index,uploadId),
    env.DB.prepare(`UPDATE backup_upload SET inflight_writes=inflight_writes+1 WHERE id=?
      AND EXISTS (SELECT 1 FROM backup_upload_chunk WHERE upload_id=? AND chunk_index=? AND claim_id=?)`).bind(uploadId,uploadId,index,claim)
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError("BACKUP_UPLOAD_BUSY", "该分块正在处理，请稍后用相同内容重试。", 409);
  let completed = false;
  try {
    await writeClaimedBackupObject(env,key,bytes,claim,async()=>Boolean(await env.DB.prepare(`SELECT c.claim_id
      FROM backup_upload_chunk c JOIN backup_upload u ON u.id=c.upload_id
      WHERE c.upload_id=? AND c.chunk_index=? AND c.claim_id=? AND c.claim_until>? AND u.cleanup_requested_at IS NULL AND u.status='uploading'`)
      .bind(uploadId,index,claim,nowIso()).first()),{customMetadata:{sha256:digest,index:String(index)},
        retired:async()=>!await env.DB.prepare("SELECT id FROM backup_upload WHERE id=? AND cleanup_requested_at IS NULL").bind(uploadId).first()});
    completed = true;
  } finally {
    await env.DB.batch([
      env.DB.prepare(`UPDATE backup_upload SET inflight_writes=MAX(0,inflight_writes-1),
        uploaded_bytes=uploaded_bytes+?,uploaded_chunks=uploaded_chunks+? WHERE id=?
        AND EXISTS (SELECT 1 FROM backup_upload_chunk WHERE upload_id=? AND chunk_index=? AND claim_id=?)`)
        .bind(completed ? bytes.byteLength : 0,completed ? 1 : 0,uploadId,uploadId,index,claim),
      env.DB.prepare("UPDATE backup_upload_chunk SET status=?,claim_id=NULL,claim_until=NULL WHERE upload_id=? AND chunk_index=? AND claim_id=?")
        .bind(completed ? "complete" : "reserved",uploadId,index,claim)
    ]);
  }
  return json({ ok: true, uploadId, index, bytes: bytes.byteLength, sha256: digest });
}

function validateManifest(body, upload) {
  const chunks = Array.isArray(body.chunks) ? body.chunks : [];
  if (chunks.length !== Number(upload.chunk_count)) throw new ApiError("BACKUP_MANIFEST_INVALID", "备份清单分块数量不一致。", 400);
  return chunks.map((chunk, index) => {
    const normalized = {
      index: Number(chunk.index),
      iv: String(chunk.iv || ""),
      tag: String(chunk.tag || ""),
      sha256: String(chunk.sha256 || ""),
      size: Number(chunk.size || 0)
    };
    if (normalized.index !== index || !/^[A-Za-z0-9_-]{16,128}$/.test(normalized.iv)
      || !/^[A-Za-z0-9_-]{16,128}$/.test(normalized.tag) || !/^[A-Za-z0-9_-]{40,128}$/.test(normalized.sha256)
      || !Number.isSafeInteger(normalized.size) || normalized.size <= 0 || normalized.size > MAX_CHUNK_BYTES + 64) {
      throw new ApiError("BACKUP_MANIFEST_INVALID", "备份清单内容无效。", 400);
    }
    return normalized;
  });
}

async function completeUpload(request, env, uploadId) {
  const session = await accountSession(request, env);
  const body = await parseJson(request, 2 * 1024 * 1024);
  const upload = await env.DB.prepare("SELECT * FROM backup_upload WHERE id = ? AND account_id = ?").bind(uploadId, session.account_id).first();
  if (upload?.status === "complete") return json({ ok: true, duplicate: true, backup: { id: upload.id, localDate: upload.local_date, storedBytes: upload.uploaded_bytes }, ...(await storageUsage(env, session.account_id)) });
  if (!upload || upload.status !== "uploading" || upload.cleanup_requested_at) throw new ApiError("BACKUP_UPLOAD_INVALID", "备份上传状态无效。", 409);
  await backupDeviceById(env, session.account_id, upload.device_id);
  const chunks = validateManifest(body, upload);
  await adoptLegacyUpload(env, upload);
  await recoverBackupUploadClaims(env, upload);
  const claim = crypto.randomUUID();
  const acquired = await env.DB.prepare(`UPDATE backup_upload SET completion_claim=?,completion_claim_until=? WHERE id=? AND status='uploading'
    AND cleanup_requested_at IS NULL AND completion_claim IS NULL AND inflight_writes=0`)
    .bind(claim,backupClaimUntil(),upload.id).run();
  if (Number(acquired.meta?.changes || 0) !== 1) throw new ApiError("BACKUP_UPLOAD_BUSY", "备份分块仍在写入或会话已关闭，请稍后重试。", 409);
  try {
  let storedBytes = 0;
  let renewedAt = Date.now();
  for (const chunk of chunks) {
    if (Date.now() - renewedAt >= 60 * 1000) {
      const renewed = await env.DB.prepare(`UPDATE backup_upload SET completion_claim_until=? WHERE id=? AND completion_claim=?
        AND completion_claim_until>? AND cleanup_requested_at IS NULL AND status='uploading'`)
        .bind(backupClaimUntil(), upload.id, claim, nowIso()).run();
      if (Number(renewed.meta?.changes || 0) !== 1) throw new ApiError('BACKUP_UPLOAD_EXPIRED', '备份完成租约已失效，请重新核对上传。', 409);
      renewedAt = Date.now();
    }
    const key = `${upload.object_prefix}/chunks/${String(chunk.index).padStart(6, "0")}.bin`;
    const head = await env.BACKUPS.head(key);
    if (!head || Number(head.size) !== chunk.size || head.customMetadata?.sha256 !== chunk.sha256) {
      throw new ApiError("BACKUP_CHUNK_MISSING", `备份分块 ${chunk.index + 1} 缺失或校验失败。`, 409);
    }
    storedBytes += Number(head.size);
  }
  if (storedBytes !== Number(upload.expected_bytes)) {
    throw new ApiError("BACKUP_SIZE_MISMATCH", "备份实际大小与上传声明不一致。", 409, {
      expectedBytes: Number(upload.expected_bytes),
      storedBytes
    });
  }
  const manifest = {
    format: "BMCLOUD-AES256-GCM-CHUNKED-V1",
    compression: "gzip",
    uploadId,
    accountId: session.account_id,
    deviceId: upload.device_id,
    localDate: upload.local_date,
    ledgerGeneration: upload.ledger_generation || "",
    appVersion: upload.app_version,
    schemaVersion: Number(upload.schema_version),
    originalBytes: Number(upload.original_bytes),
    storedBytes,
    wrappedKey: upload.wrapped_key,
    keyVersion: upload.key_version,
    chunks
  };
  const manifestText = JSON.stringify(manifest);
  await writeClaimedBackupObject(env,`${upload.object_prefix}/manifest.json`,new TextEncoder().encode(manifestText),claim,
    async()=>Boolean(await env.DB.prepare(`SELECT id FROM backup_upload WHERE id=? AND completion_claim=?
      AND completion_claim_until>? AND cleanup_requested_at IS NULL AND status='uploading'`).bind(upload.id,claim,nowIso()).first()),
    {httpMetadata:{contentType:"application/json"},
      retired:async()=>!await env.DB.prepare("SELECT id FROM backup_upload WHERE id=? AND cleanup_requested_at IS NULL").bind(upload.id).first()});
  const createdAt = nowIso();
  const committed = await env.DB.batch([
    env.DB.prepare(`INSERT INTO cloud_backup
      (id, account_id, device_id, local_date, ledger_generation, app_version, schema_version, original_bytes, stored_bytes,
       chunk_count, wrapped_key, key_version, manifest_json, object_prefix, health_status, retained_class, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'healthy', 'daily', ?
      WHERE EXISTS (SELECT 1 FROM backup_upload WHERE id=? AND completion_claim=? AND cleanup_requested_at IS NULL)`)
      .bind(upload.id, upload.account_id, upload.device_id, upload.local_date, upload.ledger_generation || "", upload.app_version, upload.schema_version,
        upload.original_bytes, storedBytes, upload.chunk_count, upload.wrapped_key, upload.key_version, manifestText, upload.object_prefix, createdAt, upload.id,claim),
    env.DB.prepare("UPDATE backup_upload SET status = 'complete', uploaded_bytes = ?, uploaded_chunks = ? WHERE id = ? AND completion_claim=? AND cleanup_requested_at IS NULL")
      .bind(storedBytes, upload.chunk_count, upload.id,claim)
  ]);
  if (Number(committed[0].meta?.changes || 0) < 1) throw new ApiError("BACKUP_UPLOAD_EXPIRED", "上传已进入清理流程，不能完成备份。", 409);
  return json({
    ok: true,
    backup: { id: upload.id, localDate: upload.local_date, storedBytes, chunkCount: upload.chunk_count, createdAt },
    ...(await storageUsage(env, session.account_id))
  });
  } finally {
    await env.DB.prepare("UPDATE backup_upload SET completion_claim=NULL,completion_claim_until=NULL WHERE id=? AND completion_claim=?").bind(upload.id,claim).run();
  }
}

async function listBackups(request, env) {
  const session = await accountSession(request, env);
  const url = new URL(request.url);
  const installId = String(url.searchParams.get("installId") || "").trim();
  const { license, device } = await backupDeviceByInstall(env, session.account_id, installId);
  const rows = await env.DB.prepare(`SELECT b.id, b.local_date, b.app_version, b.schema_version, b.original_bytes,
      b.stored_bytes, b.chunk_count, b.health_status, b.retained_class, b.created_at,
      d.id AS device_id, d.install_id, d.name AS device_name
    FROM cloud_backup b JOIN device d ON d.id = b.device_id
    WHERE b.account_id = ? AND b.device_id = ? AND b.deleted_at IS NULL AND b.cleanup_requested_at IS NULL
    ORDER BY b.created_at DESC LIMIT 500`).bind(session.account_id, device.id).all();
  const usage = await storageUsage(env, session.account_id);
  return json({ ok: true, backups: rows.results || [], ...usage, quotaBytes: Number(license.cloud_quota_bytes || 0) });
}

async function backupForAccount(env, accountId, backupId) {
  const row = await env.DB.prepare(`SELECT * FROM cloud_backup
    WHERE id = ? AND account_id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL`)
    .bind(backupId, accountId).first();
  if (!row) throw new ApiError("BACKUP_NOT_FOUND", "未找到云备份。", 404);
  return row;
}

async function unwrapBackupKey(env, backup) {
  const currentVersion = String(env.BACKUP_KEY_ID || "backup-v1");
  let privateJwk = null;
  if (backup.key_version === currentVersion && env.BACKUP_PRIVATE_JWK_B64) {
    privateJwk = JSON.parse(new TextDecoder().decode(base64UrlDecode(env.BACKUP_PRIVATE_JWK_B64)));
  } else if (env.BACKUP_PRIVATE_JWKS_B64) {
    const keyring = JSON.parse(new TextDecoder().decode(base64UrlDecode(env.BACKUP_PRIVATE_JWKS_B64)));
    privateJwk = keyring?.[backup.key_version] || null;
  }
  if (!privateJwk) throw new ApiError("BACKUP_KEY_VERSION_UNAVAILABLE", "该备份所需平台密钥不可用。", 409);
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["decrypt"]);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, key, base64UrlDecode(backup.wrapped_key)));
}

async function validateBackupForRestore(env, backup, { checkChunks = true } = {}) {
  let manifest;
  try {
    manifest = JSON.parse(backup.manifest_json);
  } catch (_error) {
    throw new ApiError("BACKUP_MANIFEST_INVALID", "备份清单无效。", 409);
  }
  const chunks = Array.isArray(manifest?.chunks) ? manifest.chunks : [];
  if (manifest?.format !== "BMCLOUD-AES256-GCM-CHUNKED-V1"
    || manifest.wrappedKey !== backup.wrapped_key || manifest.keyVersion !== backup.key_version
    || chunks.length !== Number(backup.chunk_count)
    || Number(manifest.originalBytes) !== Number(backup.original_bytes)
    || Number(manifest.storedBytes) !== Number(backup.stored_bytes)) {
    throw new ApiError("BACKUP_MANIFEST_INVALID", "备份清单与数据库记录不一致。", 409);
  }
  await unwrapBackupKey(env, backup);
  const manifestObject = await env.BACKUPS.get(backup.manifest_object_key || `${backup.object_prefix}/manifest.json`);
  if (!manifestObject || (await manifestObject.text()) !== backup.manifest_json) {
    throw new ApiError("BACKUP_MANIFEST_MISSING", "备份清单文件缺失或不一致。", 409);
  }
  for (const chunk of checkChunks ? chunks : []) {
    const object = await env.BACKUPS.head(`${backup.object_prefix}/chunks/${String(chunk.index).padStart(6, "0")}.bin`);
    if (!object || Number(object.size) !== Number(chunk.size) || object.customMetadata?.sha256 !== chunk.sha256) {
      throw new ApiError("BACKUP_CHUNK_MISSING", `备份分块 ${Number(chunk.index) + 1} 缺失或校验失败。`, 409);
    }
  }
  return manifest;
}

function joinCipherAndTag(cipher, tag) {
  const output = new Uint8Array(cipher.byteLength + tag.byteLength);
  output.set(cipher, 0);
  output.set(tag, cipher.byteLength);
  return output;
}

async function decryptedBackupResponse(env, backup, fileName, lease = null) {
  const finishLease = async () => { try { await lease?.finish(); } catch (_error) { /* The bounded lease remains until cleanup can retry. */ } };
  const rawKey = await unwrapBackupKey(env, backup);
  const aesKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
  const manifest = JSON.parse(backup.manifest_json);
  const manifestChunks = Array.isArray(manifest.chunks) ? manifest.chunks : [];
  let nextChunkIndex = 0;
  let ciphertextBytes = 0;
  const compressed = new ReadableStream({
    async pull(controller) {
      try {
        await lease?.touch();
        if (nextChunkIndex >= manifestChunks.length) {
          if (ciphertextBytes !== Number(backup.stored_bytes)) throw new Error('Backup stored byte count mismatch');
          controller.close();
          return;
        }
        const chunk = manifestChunks[nextChunkIndex];
        nextChunkIndex += 1;
        const object = await env.BACKUPS.get(`${backup.object_prefix}/chunks/${String(chunk.index).padStart(6, "0")}.bin`);
        if (!object) throw new Error(`Missing chunk ${chunk.index}`);
        if (!Number.isSafeInteger(Number(chunk.size)) || Number(chunk.size) <= 0 || Number(chunk.size) > MAX_CHUNK_BYTES + 64 || Number(object.size) !== Number(chunk.size)) throw new Error(`Chunk size mismatch ${chunk.index}`);
        const cipher = new Uint8Array(await object.arrayBuffer());
        ciphertextBytes += cipher.byteLength;
        if (cipher.byteLength !== Number(chunk.size) || ciphertextBytes > Number(backup.stored_bytes)) throw new Error(`Chunk byte count mismatch ${chunk.index}`);
        const digest = base64UrlEncode(await sha256(cipher));
        if (digest !== chunk.sha256) throw new Error(`Chunk hash mismatch ${chunk.index}`);
        const decrypted = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: base64UrlDecode(chunk.iv), tagLength: 128, additionalData: new TextEncoder().encode(`BMCLOUD-AES256-GCM-CHUNKED-V1:${chunk.index}`) },
          aesKey,
          joinCipherAndTag(cipher, base64UrlDecode(chunk.tag))
        );
        controller.enqueue(new Uint8Array(decrypted));
      } catch (error) {
        await finishLease();
        controller.error(error);
      }
    },
    async cancel() { await finishLease(); }
  });
  const declaredBytes = Number(backup.original_bytes || 0);
  const configuredLimit = maxBackupOriginalBytes(env);
  if (!Number.isSafeInteger(declaredBytes) || declaredBytes <= 0 || declaredBytes > configuredLimit) {
    throw new ApiError("BACKUP_SIZE_LIMIT_EXCEEDED", "备份声明的明文大小超过安全限制。", 413);
  }
  let plaintextBytes = 0;
  let pendingTail = null;
  const limiter = new TransformStream({
    transform(chunk, controller) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk || 0);
      const nextBytes = plaintextBytes + bytes.byteLength;
      if (!Number.isSafeInteger(nextBytes) || nextBytes > declaredBytes || nextBytes > configuredLimit) {
        controller.terminate();
        return;
      }
      plaintextBytes = nextBytes;
      if (!bytes.byteLength) return;
      if (pendingTail) controller.enqueue(pendingTail);
      if (bytes.byteLength > 1) controller.enqueue(bytes.subarray(0, bytes.byteLength - 1));
      pendingTail = bytes.slice(bytes.byteLength - 1);
    },
    async flush(controller) {
      await finishLease();
      if (plaintextBytes !== declaredBytes) {
        return;
      }
      if (pendingTail) controller.enqueue(pendingTail);
    }
  });
  const plaintext = compressed.pipeThrough(new DecompressionStream("gzip")).pipeThrough(limiter);
  return new Response(plaintext, {
    headers: {
      "content-type": "application/vnd.sqlite3",
      "content-length": String(declaredBytes),
      "content-disposition": `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/g, "-")}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-backup-original-bytes": String(declaredBytes)
    }
  });
}

async function customerDownload(request, env, backupId) {
  const session = await accountSession(request, env);
  const installId = String(new URL(request.url).searchParams.get("installId") || "").trim();
  const { device } = await backupDeviceByInstall(env, session.account_id, installId);
  const backup = await backupForAccount(env, session.account_id, backupId);
  if (String(backup.device_id) !== String(device.id)) throw new ApiError("BACKUP_NOT_FOUND", "未找到云备份。", 404);
  assertClientBackupCapacity(request, backup);
  const lease = await downloadLease(env, backup);
  try { return await decryptedBackupResponse(env, backup, `business-manager-${backup.local_date}.sqlite`, lease); }
  catch (error) { await lease?.finish().catch(() => {}); throw error; }
}

async function sellerListBackups(request, env, forcedAccountId = "") {
  const seller = await sellerSession(request, env);
  const url = new URL(request.url);
  const accountId = String(forcedAccountId || url.searchParams.get("accountId") || "").trim();
  const groupBy = String(url.searchParams.get("groupBy") || "").trim();
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
  const health = String(url.searchParams.get("health") || "").trim();
  const keyVersion = String(url.searchParams.get("keyVersion") || "").trim();
  const { page, pageSize, offset } = sellerBackupPageValues(url);
  const match = cloudSearchTerm(search);
  const where = `WHERE (? = '' OR b.account_id = ?)
    AND (? = '' OR ${match.sql('a.username')} OR ${match.sql('d.name')} OR ${match.sql('d.install_id')})
    AND (? = '' OR b.health_status = ?) AND (? = '' OR b.key_version = ?)
    AND b.deleted_at IS NULL AND b.cleanup_requested_at IS NULL`;
  const binds = [accountId, accountId, search, match.value, match.value, match.value, health, health, keyVersion, keyVersion];
  if (groupBy === "account" && !accountId) {
    const groupCount = await env.DB.prepare(`SELECT COUNT(DISTINCT b.account_id) AS count
      FROM cloud_backup b JOIN account a ON a.id = b.account_id JOIN device d ON d.id = b.device_id
      ${where}`).bind(...binds).first();
    const groups = await env.DB.prepare(`SELECT b.account_id, a.username,
        COUNT(*) AS backup_count, COALESCE(SUM(b.stored_bytes), 0) AS stored_bytes,
        COALESCE(SUM(b.original_bytes), 0) AS original_bytes, MAX(b.created_at) AS latest_at,
        COUNT(DISTINCT b.device_id) AS device_count
      FROM cloud_backup b JOIN account a ON a.id = b.account_id JOIN device d ON d.id = b.device_id
      ${where} GROUP BY b.account_id, a.username ORDER BY latest_at DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
    await sellerAudit(env, request, seller, "backups-viewed", { reason: "seller-console-grouped", detail: { count: groups.results?.length || 0, groupBy: "account" } });
    return json({ ok: true, groupBy: "account", groups: (groups.results || []).map((row) => ({
      accountId: row.account_id, username: row.username, backupCount: Number(row.backup_count || 0),
      storedBytes: Number(row.stored_bytes || 0), originalBytes: Number(row.original_bytes || 0),
      latestAt: row.latest_at, deviceCount: Number(row.device_count || 0)
    })), totalGroups: Number(groupCount?.count || 0), page, pageSize, currentBackupKeyVersion: String(env.BACKUP_KEY_ID || "backup-v1") });
  }
  const rows = await env.DB.prepare(`SELECT b.id, b.account_id, b.local_date, b.app_version, b.schema_version,
      b.original_bytes, b.stored_bytes, b.health_status, b.key_version, b.created_at, d.name AS device_name, d.install_id, a.username
    FROM cloud_backup b JOIN device d ON d.id = b.device_id JOIN account a ON a.id = b.account_id
    ${where} ORDER BY b.created_at DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  await sellerAudit(env, request, seller, "backups-viewed", { accountId: accountId || null, reason: "seller-console", detail: { count: rows.results?.length || 0 } });
  return json({ ok: true, backups: rows.results || [], total: Number((await env.DB.prepare(`SELECT COUNT(*) AS count FROM cloud_backup b JOIN device d ON d.id = b.device_id JOIN account a ON a.id = b.account_id ${where}`).bind(...binds).first())?.count || 0), page, pageSize, currentBackupKeyVersion: String(env.BACKUP_KEY_ID || "backup-v1") });
}

async function sellerRewrapBackup(request, env, backupId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = String(body.reason || "").trim();
  if (reason.length < 3) throw new ApiError("SELLER_REASON_REQUIRED", "重新包装备份密钥前必须填写处理原因。", 400);
  const backup = await env.DB.prepare(`SELECT * FROM cloud_backup
    WHERE id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL`).bind(backupId).first();
  if (!backup) throw new ApiError("BACKUP_NOT_FOUND", "未找到云备份。", 404);
  const currentVersion = String(env.BACKUP_KEY_ID || "backup-v1");
  await validateBackupForRestore(env, backup);
  if (backup.key_version === currentVersion) return json({ ok: true, backupId, keyVersion: currentVersion, changed: false });
  const rawKey = await unwrapBackupKey(env, backup);
  const publicJwk = JSON.parse(new TextDecoder().decode(base64UrlDecode(env.BACKUP_PUBLIC_JWK_B64)));
  const publicKey = await crypto.subtle.importKey("jwk", publicJwk, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const wrappedKey = base64UrlEncode(new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, rawKey)));
  const manifest = JSON.parse(backup.manifest_json);
  manifest.wrappedKey = wrappedKey;
  manifest.keyVersion = currentVersion;
  const manifestText = JSON.stringify(manifest);
  const operationId = crypto.randomUUID();
  const manifestKey = `${backup.object_prefix}/manifests/${operationId}.json`;
  await env.DB.prepare("INSERT INTO backup_manifest_operation (id,backup_id,object_key,expires_at,created_at) VALUES (?,?,?,?,?)")
    .bind(operationId, backupId, manifestKey, addMs(nowIso(), 10 * 60 * 1000), nowIso()).run();
  try {
    await env.BACKUPS.put(manifestKey, manifestText, { httpMetadata: { contentType: "application/json" } });
    const uploaded = await env.BACKUPS.get(manifestKey);
    if (!uploaded || await uploaded.text() !== manifestText) throw new ApiError("BACKUP_MANIFEST_WRITE_FAILED", "新备份清单校验失败，原备份未改变。", 502);
  } catch (error) {
    // No commit has been attempted; this unique object cannot be referenced.
    try {
      await env.BACKUPS.delete(manifestKey);
      await env.DB.prepare("DELETE FROM backup_manifest_operation WHERE id=?").bind(operationId).run();
    } catch { /* The lease-backed cleanup record remains for a later retry. */ }
    throw error;
  }
  let commitError;
  try {
    await env.DB.batch([
      env.DB.prepare(`UPDATE cloud_backup SET wrapped_key = ?, key_version = ?, manifest_json = ?, manifest_object_key = ?, last_rewrap_operation_id = ?
        WHERE id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL AND manifest_json = ? AND wrapped_key = ? AND key_version = ?
          AND EXISTS (SELECT 1 FROM backup_manifest_operation WHERE id=? AND status='pending' AND expires_at > ?)`)
        .bind(wrappedKey, currentVersion, manifestText, manifestKey, operationId, backup.id, backup.manifest_json, backup.wrapped_key, backup.key_version, operationId, nowIso()),
      sellerAuditStatement(env, request, seller, "backup-key-rewrapped", { accountId: backup.account_id, backupId, reason, targetType: "backup", targetId: backupId,
        detail: { operationId, from: backup.key_version, to: currentVersion },
        conditionSql: "EXISTS (SELECT 1 FROM cloud_backup WHERE id = ? AND last_rewrap_operation_id = ?)", conditionBinds: [backupId, operationId] }),
      env.DB.prepare("DELETE FROM backup_manifest_operation WHERE id=? AND EXISTS (SELECT 1 FROM cloud_backup WHERE id=? AND last_rewrap_operation_id=?)")
        .bind(operationId, backupId, operationId)
    ]);
  } catch (error) { commitError = error; }
  // Read back even after a transport failure: the D1 transaction may have committed.
  const current = await env.DB.prepare("SELECT * FROM cloud_backup WHERE id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL").bind(backupId).first();
  if (current?.last_rewrap_operation_id === operationId) {
    await validateBackupForRestore(env, current);
    return json({ ok: true, backupId, keyVersion: currentVersion, operationId, changed: true });
  }
  await env.BACKUPS.delete(manifestKey);
  await env.DB.prepare("DELETE FROM backup_manifest_operation WHERE id=?").bind(operationId).run();
  if (current?.key_version === currentVersion) {
    await validateBackupForRestore(env, current);
    return json({ ok: true, backupId, keyVersion: currentVersion, changed: false });
  }
  if (commitError) throw commitError;
  throw new ApiError("REVISION_CONFLICT", "备份已被其他操作修改，请重试。", 409);
}

async function sellerDownload(request, env, backupId) {
  const seller = await sellerSession(request, env, { sensitive: true });
  const url = new URL(request.url);
  const reason = String(url.searchParams.get("reason") || "").trim();
  if (reason.length < 3) throw new ApiError("SELLER_REASON_REQUIRED", "下载明文数据库前必须填写处理原因。", 400);
  const backup = await env.DB.prepare(`SELECT * FROM cloud_backup
    WHERE id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL`).bind(backupId).first();
  if (!backup) throw new ApiError("BACKUP_NOT_FOUND", "未找到云备份。", 404);
  await sellerAudit(env, request, seller, "backup-plaintext-download", { accountId: backup.account_id, backupId, reason });
  const lease = await downloadLease(env, backup);
  try { return await decryptedBackupResponse(env, backup, `customer-${backup.account_id}-${backup.local_date}.sqlite`, lease); }
  catch (error) { await lease?.finish().catch(() => {}); throw error; }
}

async function sellerRestorePackage(request, env, backupId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = String(body.reason || "").trim();
  if (reason.length < 3) throw new ApiError("SELLER_REASON_REQUIRED", "生成恢复包前必须填写处理原因。", 400);
  const backup = await env.DB.prepare(`SELECT * FROM cloud_backup
    WHERE id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL`).bind(backupId).first();
  if (!backup) throw new ApiError("BACKUP_NOT_FOUND", "未找到云备份。", 404);
  await validateBackupForRestore(env, backup);
  const token = randomToken(48);
  const tokenHash = await hmacSha256(env.RESTORE_TOKEN_PEPPER, token);
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const protocol=body.protocolVersion===3 || String(env.RESTORE_PACKAGE_PROTOCOL || "2")==="3" || String(env.RESTORE_LEGACY_DISABLED || "0")==="1" ? 3 : 2;
  const tokenId = crypto.randomUUID();
  const results = await env.DB.batch([env.DB.prepare(`INSERT INTO restore_token
    (id, account_id, backup_id, token_hash, purpose, expires_at, created_at, protocol_version)
    SELECT ?, ?, ?, ?, 'seller-package', ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM cloud_backup WHERE id=? AND deleted_at IS NULL AND cleanup_requested_at IS NULL)`)
    .bind(tokenId, backup.account_id, backup.id, tokenHash, expiresAt, createdAt,protocol,backup.id),
    sellerAuditStatement(env, request, seller, "backup-restore-package-created", { accountId: backup.account_id, backupId, reason, targetType: "backup", targetId: backupId, detail: { expiresAt },
      conditionSql: 'EXISTS (SELECT 1 FROM restore_token WHERE id=?)', conditionBinds: [tokenId] })]);
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError('BACKUP_NOT_FOUND', '备份已进入清理流程，未生成恢复包。', 409);
  const packageValue = {
    format: `BMRESTORE-V${protocol}`,
    ...(protocol===3?{minimumClientVersion:"0.1.21"}:{}),
    apiBaseUrl: env.PUBLIC_API_BASE_URL,
    token,
    backupId,
    accountId: backup.account_id,
    localDate: backup.local_date,
    originalBytes: Number(backup.original_bytes),
    ...(Number(backup.original_bytes) > LEGACY_MAX_BACKUP_ORIGINAL_BYTES ? { requiredBackupProtocol: 2, requiredMaxOriginalBytes: Number(backup.original_bytes) } : {}),
    expiresAt
  };
  return new Response(JSON.stringify(packageValue, null, 2), {
    status: 201,
    headers: {
      "content-type": "application/vnd.business-manager.restore+json",
      "content-disposition": `attachment; filename="business-manager-${backup.local_date}.bmrestore"`,
      "cache-control": "no-store"
    }
  });
}

function assertRestoreProtocol(record, env, protocol, completing = false) {
  const version = Number(record?.protocol_version || 1);
  if ((protocol === 3 && version !== 3) || (protocol !== 3 && version >= 3)) {
    throw new ApiError("RESTORE_PROTOCOL_MISMATCH", "恢复包协议不匹配，请使用对应版本的软件。", 410);
  }
  if (protocol !== 3 && String(env.RESTORE_LEGACY_DISABLED || "") === "1"
    && !record?.completed_at && (!completing || !record?.claimed_at || new Date(record.claim_expires_at).getTime() <= Date.now())) {
    throw new ApiError("RESTORE_LEGACY_RETIRED", "旧恢复包已停用，请生成新版恢复包。", 410);
  }
}

function restoreHeaderToken(request) {
  const match = (request.headers.get("authorization") || "").match(/^Bearer ([A-Za-z0-9_-]{32,256})$/);
  if (!match) throw new ApiError("RESTORE_AUTH_REQUIRED", "恢复凭据无效。", 401);
  return match[1];
}

async function resolveRestore(request, env, token, protocol = 2) {
  const hash = await hmacSha256(env.RESTORE_TOKEN_PEPPER, token);
  const record = await env.DB.prepare(`SELECT * FROM restore_token WHERE token_hash = ? AND purpose = 'seller-package'
    AND used_at IS NULL AND completed_at IS NULL`).bind(hash).first();
  if (!record || new Date(record.expires_at).getTime() <= Date.now()) throw new ApiError("RESTORE_PACKAGE_EXPIRED", "恢复包无效或已过期。", 410);
  assertRestoreProtocol(record, env, protocol);
  const backup = await backupForAccount(env, record.account_id, record.backup_id);
  assertClientBackupCapacity(request, backup);
  if (Number(record.protocol_version || 1) < 2) {
    const changed = await env.DB.prepare("UPDATE restore_token SET used_at = ? WHERE id = ? AND used_at IS NULL")
      .bind(nowIso(), record.id).run();
    if (Number(changed.meta?.changes || 0) !== 1) throw new ApiError("RESTORE_PACKAGE_USED", "恢复包已经使用。", 410);
    return decryptedBackupResponse(env, backup, `business-manager-${backup.local_date}.sqlite`);
  }
  // Validate each ciphertext while streaming. Repeating every R2 HEAD here
  // would turn an accepted 8,192-part backup into over 16,000 subrequests.
  await validateBackupForRestore(env, backup, { checkChunks: false });
  const claimedAt = nowIso();
  const leaseSchemaSupported = await restoreLeaseSupported(env);
  const renewable = protocol === 3 && request.headers.get('x-business-manager-backup-protocol') === '2' && leaseSchemaSupported;
  if (Number(backup.original_bytes) > LEGACY_MAX_BACKUP_ORIGINAL_BYTES && !renewable) throw new ApiError('BACKUP_SERVICE_UPGRADE_REQUIRED', '云端尚未支持大账本恢复租约，请升级云服务后重试。', 409);
  const claimId = renewable ? crypto.randomUUID() : null;
  const claimLimitAt = renewable ? new Date(Date.now() + restoreSessionBudget(backup.original_bytes)).toISOString() : null;
  const claimExpiresAt = new Date(Date.now() + RESTORE_CLAIM_MS).toISOString();
  const changed = await env.DB.prepare(`UPDATE restore_token SET claimed_at = ?, claim_expires_at = ?${leaseSchemaSupported ? ', claim_id = ?, claim_limit_at = ?' : ''}
    WHERE id = ? AND used_at IS NULL AND completed_at IS NULL
      AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
      AND EXISTS (SELECT 1 FROM cloud_backup b WHERE b.id=restore_token.backup_id AND b.deleted_at IS NULL AND b.cleanup_requested_at IS NULL)`)
    .bind(claimedAt, claimExpiresAt, ...(leaseSchemaSupported ? [claimId, claimLimitAt] : []), record.id, claimedAt).run();
  if (Number(changed.meta?.changes || 0) !== 1) {
    throw new ApiError("RESTORE_PACKAGE_CLAIMED", "恢复包正在另一恢复流程中使用，请在租约过期后重试。", 409, {
      claimExpiresAt: record.claim_expires_at || null
    });
  }
  const response = await decryptedBackupResponse(env, backup, `business-manager-${backup.local_date}.sqlite`);
  response.headers.set("x-restore-claim-expires-at", claimExpiresAt);
  response.headers.set("x-restore-protocol", String(protocol));
  if (renewable) {
    response.headers.set('x-restore-claim-id', claimId);
    response.headers.set('x-restore-claim-limit-at', claimLimitAt);
  }
  return response;
}

async function completeRestore(env, token, protocol = 2, claimId = '') {
  const hash = await hmacSha256(env.RESTORE_TOKEN_PEPPER, token);
  const record = await env.DB.prepare(`SELECT * FROM restore_token
    WHERE token_hash = ? AND purpose = 'seller-package'`).bind(hash).first();
  const completedAt = nowIso();
  if (record) assertRestoreProtocol(record, env, protocol, true);
  if (record?.completed_at && Number(record.protocol_version || 1) >= 2) {
    return json({ ok: true, completedAt: record.completed_at, alreadyCompleted: true });
  }
  if (!record || Number(record.protocol_version || 1) < 2
    || record.used_at) {
    throw new ApiError("RESTORE_PACKAGE_USED", "恢复包无效、已过期或已经使用。", 410);
  }
  if (record.claim_id && record.claim_id !== claimId) throw new ApiError('RESTORE_CLAIM_MISMATCH', '恢复租约已变化，本次确认未消费其他恢复流程的凭据。', 409);
  if (record.claim_id && (!record.claim_limit_at || new Date(record.claim_limit_at).getTime() <= Date.now())) throw new ApiError('RESTORE_CLAIM_EXPIRED', '恢复确认已超过本次流程的最长时限，请联系服务方核对；无需再次覆盖账本。', 409);
  if (!record.claim_id && (!record.claim_expires_at || new Date(record.claim_expires_at).getTime() <= Date.now())) {
    throw new ApiError("RESTORE_CLAIM_EXPIRED", "恢复包下载租约已过期，请重新下载后再确认。", 409);
  }
  const changed = await env.DB.prepare(`UPDATE restore_token SET completed_at = ?, used_at = ?
    WHERE id = ? AND used_at IS NULL AND completed_at IS NULL AND ${record.claim_id ? 'claim_id = ? AND claim_limit_at > ?' : "claim_expires_at > ? AND claimed_at = ?" + (Object.hasOwn(record, 'claim_id') ? ' AND claim_id IS NULL' : '')}`)
    .bind(completedAt, completedAt, record.id, ...(record.claim_id ? [claimId, completedAt] : [completedAt, record.claimed_at])).run();
  if (Number(changed.meta?.changes || 0) !== 1) throw new ApiError("RESTORE_PACKAGE_USED", "恢复包已经使用。", 410);
  return json({ ok: true, completedAt });
}

async function renewRestore(request, env) {
  const token = restoreHeaderToken(request), claimId = String(request.headers.get('x-restore-claim-id') || '');
  if (!/^[a-f0-9-]{36}$/i.test(claimId) || !await restoreLeaseSupported(env)) throw new ApiError('RESTORE_CLAIM_MISMATCH', '恢复租约无效。', 409);
  const body = await parseJson(request, 1024);
  const hash = await hmacSha256(env.RESTORE_TOKEN_PEPPER, token), now = nowIso();
  const record = await env.DB.prepare("SELECT * FROM restore_token WHERE token_hash=? AND purpose='seller-package'").bind(hash).first();
  if (record) assertRestoreProtocol(record, env, 3);
  if (!record || record.claim_id !== claimId || record.used_at || record.completed_at || !record.claim_limit_at
    || record.claim_expires_at <= now || record.claim_limit_at <= now) throw new ApiError('RESTORE_CLAIM_EXPIRED', '恢复租约已失效，请停止当前恢复流程。', 409);
  const expiresAt = new Date(Math.min(new Date(record.claim_limit_at).getTime(), Date.now() + (body.phase === 'installing' ? RESTORE_INSTALL_CLAIM_MS : RESTORE_CLAIM_MS))).toISOString();
  const changed = await env.DB.prepare(`UPDATE restore_token SET claim_expires_at=? WHERE id=? AND claim_id=?
    AND used_at IS NULL AND completed_at IS NULL AND claim_expires_at>? AND claim_limit_at>?`)
    .bind(expiresAt, record.id, claimId, now, now).run();
  if (Number(changed.meta?.changes || 0) !== 1) throw new ApiError('RESTORE_CLAIM_EXPIRED', '恢复租约已失效。', 409);
  return json({ ok: true, claimExpiresAt: expiresAt, claimLimitAt: record.claim_limit_at });
}

async function cleanupManifestOperations(env) {
  const operations = (await env.DB.prepare("SELECT * FROM backup_manifest_operation WHERE status='cleanup' OR expires_at <= ? ORDER BY created_at LIMIT 100").bind(nowIso()).all()).results || [];
  for (const operation of operations) {
    await env.DB.prepare("UPDATE backup_manifest_operation SET status='cleanup' WHERE id=? AND (status='cleanup' OR expires_at <= ?)").bind(operation.id, nowIso()).run();
    const claim = await env.DB.prepare("SELECT * FROM backup_manifest_operation WHERE id=? AND status='cleanup'").bind(operation.id).first();
    if (!claim) continue;
    const backup = await env.DB.prepare("SELECT manifest_object_key FROM cloud_backup WHERE id=?").bind(operation.backup_id).first();
    if (backup?.manifest_object_key !== operation.object_key) await env.BACKUPS.delete(operation.object_key);
    await env.DB.prepare("DELETE FROM backup_manifest_operation WHERE id=? AND status='cleanup'").bind(operation.id).run();
  }
}

export async function cleanupBackups(env) {
  await cleanupManifestOperations(env);
  await retentionDeletes(env);
  const now = nowIso();
  const expiredUploads = (await env.DB.prepare("SELECT * FROM backup_upload WHERE (status = 'uploading' AND expires_at < ?) OR status='aborted'").bind(now).all()).results || [];
  for (const upload of expiredUploads) {
    await queueUploadCleanup(env, upload);
  }
  await processCleanupQueue(env);
  const leaseSchemaSupported = await restoreLeaseSupported(env);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM auth_challenge WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM cloud_session WHERE refresh_expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < datetime(?, '-30 days'))").bind(now, now),
    env.DB.prepare(`DELETE FROM restore_token WHERE expires_at < ? AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
      ${leaseSchemaSupported ? 'AND (claim_limit_at IS NULL OR claim_limit_at <= ?)' : ''}`).bind(now, now, ...(leaseSchemaSupported ? [now] : [])),
    env.DB.prepare(`DELETE FROM account WHERE status = 'pending' AND unlicensed_expires_at < ?
      AND NOT EXISTS (SELECT 1 FROM account_license l WHERE l.account_id = account.id)`).bind(now),
    env.DB.prepare("DELETE FROM rate_limit WHERE window_started_at < datetime(?, '-1 day')").bind(now),
    env.DB.prepare("DELETE FROM device_nonce WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM dashboard_sync_event WHERE created_at < datetime(?, '-30 days')").bind(now)
  ]);
}

export async function handleBackups(request, env, pathname) {
  if (request.method === "GET" && pathname === "/v1/restores/v3/download") return resolveRestore(request, env, restoreHeaderToken(request), 3);
  if (request.method === "POST" && pathname === "/v1/restores/v3/complete") return completeRestore(env, restoreHeaderToken(request), 3, request.headers.get('x-restore-claim-id') || '');
  if (request.method === 'POST' && pathname === '/v1/restores/v3/renew') return renewRestore(request, env);
  if (request.method === "POST" && pathname === "/v1/backups/begin") return beginUpload(request, env);
  if (request.method === "GET" && pathname === "/v1/backups") return listBackups(request, env);
  const chunk = routeMatch(pathname, "/v1/backups/:uploadId/chunks/:index");
  if (request.method === "PUT" && chunk) return uploadChunk(request, env, chunk.uploadId, chunk.index);
  const complete = routeMatch(pathname, "/v1/backups/:uploadId/complete");
  if (request.method === "POST" && complete) return completeUpload(request, env, complete.uploadId);
  const download = routeMatch(pathname, "/v1/backups/:backupId/download");
  if (request.method === "GET" && download) return customerDownload(request, env, download.backupId);
  const accountBackups = routeMatch(pathname, "/v1/seller/accounts/:accountId/backups");
  if (request.method === "GET" && accountBackups) return sellerListBackups(request, env, accountBackups.accountId);
  if (request.method === "GET" && pathname === "/v1/seller/backups") return sellerListBackups(request, env);
  const sellerDownloadMatch = routeMatch(pathname, "/v1/seller/backups/:backupId/download");
  if (request.method === "GET" && sellerDownloadMatch) return sellerDownload(request, env, sellerDownloadMatch.backupId);
  const sellerPackage = routeMatch(pathname, "/v1/seller/backups/:backupId/restore-package");
  if (request.method === "POST" && sellerPackage) return sellerRestorePackage(request, env, sellerPackage.backupId);
  const sellerRewrap = routeMatch(pathname, "/v1/seller/backups/:backupId/rewrap");
  if (request.method === "POST" && sellerRewrap) return sellerRewrapBackup(request, env, sellerRewrap.backupId);
  const resolve = routeMatch(pathname, "/v1/restores/:token/download");
  if (request.method === "GET" && resolve) return resolveRestore(request, env, resolve.token);
  const restoreComplete = routeMatch(pathname, "/v1/restores/:token/complete");
  if (request.method === "POST" && restoreComplete) return completeRestore(env, restoreComplete.token);
  return null;
}
