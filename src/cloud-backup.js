const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { Transform, Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { localDateStamp } = require("./shared/local-time");

const CLOUD_BACKUP_FORMAT = "BMCLOUD-AES256-GCM-CHUNKED-V1";
const CLOUD_CHUNK_BYTES = 8 * 1024 * 1024;
const LEGACY_MAX_BACKUP_ORIGINAL_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_BACKUP_ORIGINAL_BYTES = 32 * 1024 * 1024 * 1024;
const CLOUD_ERROR_MAX_BYTES = 256 * 1024;
const MAX_DOWNLOAD_MS = 12 * 60 * 60 * 1000;

function backupDownloadBudget(originalBytes) {
  return Math.min(MAX_DOWNLOAD_MS, 5 * 60 * 1000 + Math.ceil(Number(originalBytes) / (1024 * 1024)) * 1000);
}

function declaredBackupBytes(response, maximum) {
  const value = Number(response.headers?.get?.('x-backup-original-bytes') || 0);
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw Object.assign(new Error('云备份缺少有效的明文大小声明或超过恢复上限。'), { code: 'CLOUD_BACKUP_SIZE_INVALID' });
  return value;
}

async function readBoundedErrorPayload(response) {
  if (!response?.body) return {};
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > CLOUD_ERROR_MAX_BYTES) {
        await reader.cancel("cloud-error-body-too-large").catch(() => {});
        return {};
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch (_error) {}
  }
  try { return JSON.parse(Buffer.concat(chunks, total).toString("utf8")); } catch (_error) { return {}; }
}

function atomicWrite(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, value, "utf8");
  fs.renameSync(tempPath, filePath);
}

function createCloudBackupService(options = {}) {
  const cloud = options.cloudService;
  const config = options.config?.cloud || {};
  const userDataPath = options.userDataPath;
  const appVersion = options.appVersion || "0.0.0";
  const statePath = path.join(userDataPath, "cloud-backup-state.json");
  const tempRoot = path.join(userDataPath, "cloud-backup-temp");
  const createLocalBackup = options.createLocalBackup;
  const databaseHealthCheck = options.databaseHealthCheck;
  const restoreDatabaseFile = options.restoreDatabaseFile;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const maxOriginalBytes = Number.isSafeInteger(Number(config.maxBackupOriginalBytes)) && Number(config.maxBackupOriginalBytes) > 0
    ? Math.min(Number(config.maxBackupOriginalBytes), DEFAULT_MAX_BACKUP_ORIGINAL_BYTES)
    : DEFAULT_MAX_BACKUP_ORIGINAL_BYTES;
  let activeTask = null;
  let activeContext = null;
  const currentLedgerGeneration = () => String(options.getLedgerGeneration?.() || "");
  const capabilityHeaders = () => ({ 'x-business-manager-backup-protocol': '2', 'x-business-manager-backup-max-bytes': String(maxOriginalBytes) });
  // Real CloudService instances keep these records in a separate safeStorage
  // vault. Unit-test adapters can supply an isolated confirmationStore.
  let adapterRecords = [];
  const confirmationStore = options.confirmationStore || {
    read: () => cloud.readRestoreConfirmations ? cloud.readRestoreConfirmations() : adapterRecords,
    write: entries => cloud.writeRestoreConfirmations ? cloud.writeRestoreConfirmations(entries) : (adapterRecords = entries)
  };
  const readConfirmations = () => confirmationStore.read();
  function saveConfirmation(entry) {
    const entries = readConfirmations().filter(row => row.id !== entry.id);
    if (entries.length >= 20) throw Object.assign(new Error('待确认恢复任务过多，请先处理已有任务。'), { code: 'CLOUD_RESTORE_STORAGE_FULL' });
    confirmationStore.write([...entries, entry]);
  }
  function removeConfirmation(id) { confirmationStore.write(readConfirmations().filter(row => row.id !== id)); }
  function confirmationStatus(entry, error = null) {
    return { id: entry.id, backupId: entry.backupId, status: 'pending', localState: entry.localState, createdAt: entry.createdAt,
      code: error?.code || entry.errorCode || 'CLOUD_RESTORE_CONFIRMATION_PENDING',
      message: entry.localState === 'restored' ? '账本已恢复，云端确认待重试；无需再次覆盖账本。'
        : '恢复结果正在等待本机提交记录核对，确认操作不会再次覆盖账本。' };
  }
  function pendingRestoreConfirmations() {
    return readConfirmations().map(entry => confirmationStatus(entry));
  }

  function contextKey() {
    return crypto.createHash("sha256").update(JSON.stringify([
      cloud.secure?.account?.id || cloud.status()?.account?.id || "", cloud.device?.installId || "",
      currentLedgerGeneration() || "legacy", path.resolve(userDataPath)
    ])).digest("hex");
  }

  function invalidateContext() {
    if (activeContext && activeContext.key !== contextKey()) activeContext.controller.abort();
  }

  function assertContext(context) {
    if (context.key !== contextKey() || context.controller.signal.aborted) {
      context.controller.abort();
      throw Object.assign(new Error("云账号、设备或账本已变化，原备份任务已取消。"), { code: "CLOUD_BACKUP_CONTEXT_CHANGED" });
    }
  }

  function readState() {
    try { return JSON.parse(fs.readFileSync(statePath, "utf8")); } catch (_error) { return {}; }
  }

  function writeState(patch) {
    atomicWrite(statePath, `${JSON.stringify({ ...readState(), ...patch }, null, 2)}\n`);
  }

  async function prepareEncryptedBackup(sourcePath, schemaVersion, context) {
    fs.mkdirSync(tempRoot, { recursive: true });
    const taskId = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const compressedPath = path.join(tempRoot, `${taskId}.sqlite.gz`);
    const originalBytes = fs.statSync(sourcePath).size;
    if (!Number.isSafeInteger(originalBytes) || originalBytes <= 0 || originalBytes > maxOriginalBytes) throw Object.assign(new Error('本地数据库超过云备份支持的大小上限。'), { code: 'CLOUD_BACKUP_SIZE_INVALID' });
    const publicConfig = await cloud.request('/v1/public/config', { auth: false, timeoutMs: 30000, signal: context.controller.signal });
    assertContext(context);
    const capabilities = publicConfig?.backupCapabilities;
    const serverLimit = Number.isSafeInteger(capabilities?.maxOriginalBytes) && capabilities.maxOriginalBytes > 0
      ? capabilities.maxOriginalBytes : LEGACY_MAX_BACKUP_ORIGINAL_BYTES;
    if (originalBytes > serverLimit) throw Object.assign(new Error('云服务尚未支持当前账本大小，请先升级云服务；本地备份已保留。'), { code: 'CLOUD_BACKUP_SERVER_UPGRADE_REQUIRED' });
    try {
      await pipeline(fs.createReadStream(sourcePath), zlib.createGzip({ level: zlib.constants.Z_BEST_COMPRESSION }), fs.createWriteStream(compressedPath), { signal: context.controller.signal });
    } catch (error) { fs.rmSync(compressedPath, { force: true }); throw error; }
    const compressedBytes = fs.statSync(compressedPath).size;
    const key = crypto.randomBytes(32);
    try {
      const publicKey = crypto.createPublicKey({ key: config.backupPublicJwk, format: "jwk" });
      const wrappedKey = crypto.publicEncrypt({ key: publicKey, oaepHash: "sha256", padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, key).toString("base64url");
      const chunkCount = Math.max(1, Math.ceil(compressedBytes / CLOUD_CHUNK_BYTES));
      return { taskId, compressedPath, originalBytes, compressedBytes, key, wrappedKey, chunkCount, schemaVersion };
    } catch (error) { key.fill(0); fs.rmSync(compressedPath, { force: true }); throw error; }
  }

  function encryptChunk(plain, key, index) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${CLOUD_BACKUP_FORMAT}:${index}`));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ciphertext,
      manifest: {
        index,
        iv: iv.toString("base64url"),
        tag: tag.toString("base64url"),
        sha256: crypto.createHash("sha256").update(ciphertext).digest("base64url"),
        size: ciphertext.length
      }
    };
  }

  async function uploadPrepared(prepared, localDate, context) {
    assertContext(context);
    const begin = await cloud.request("/v1/backups/begin", {
      method: "POST",
      json: {
        installId: cloud.device.installId,
        localDate,
        ledgerGeneration: context.generation,
        appVersion,
        schemaVersion: Number(prepared.schemaVersion || 0),
        originalBytes: prepared.originalBytes,
        expectedBytes: prepared.compressedBytes,
        chunkCount: prepared.chunkCount,
        wrappedKey: prepared.wrappedKey,
        keyVersion: config.backupKeyId
      },
      timeoutMs: 30000, signal: context.controller.signal
    });
    assertContext(context);
    if (context.generation && begin.ledgerGeneration !== context.generation) throw Object.assign(new Error("云备份服务尚不支持当前账本代次，请升级服务后重试；未标记备份成功。"), { code: "CLOUD_BACKUP_GENERATION_UNSUPPORTED" });
    if (begin.duplicate && begin.status === "complete") return { duplicate: true, uploadId: begin.uploadId };
    const handle = await fs.promises.open(prepared.compressedPath, "r");
    const chunks = [];
    try {
      for (let index = 0; index < prepared.chunkCount; index += 1) {
        assertContext(context);
        const buffer = Buffer.alloc(Math.min(CLOUD_CHUNK_BYTES, prepared.compressedBytes - index * CLOUD_CHUNK_BYTES));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, index * CLOUD_CHUNK_BYTES);
        if (!bytesRead) throw new Error(`云备份分块 ${index + 1} 读取失败。`);
        const encrypted = encryptChunk(buffer.subarray(0, bytesRead), prepared.key, index);
        await cloud.request(`/v1/backups/${encodeURIComponent(begin.uploadId)}/chunks/${index}`, {
          method: "PUT",
          body: encrypted.ciphertext,
          headers: { "content-type": "application/octet-stream", "x-backup-sha256": encrypted.manifest.sha256 },
          timeoutMs: 120000, signal: context.controller.signal
        });
        chunks.push(encrypted.manifest);
        assertContext(context);
        onProgress({ phase: "uploading", completed: index + 1, total: prepared.chunkCount, percent: Math.round(((index + 1) / prepared.chunkCount) * 100) });
      }
    } finally {
      await handle.close();
    }
    assertContext(context);
    return cloud.request(`/v1/backups/${encodeURIComponent(begin.uploadId)}/complete`, {
      method: "POST", json: { chunks }, timeoutMs: Math.min(10 * 60 * 1000, 60000 + prepared.chunkCount * 100), signal: context.controller.signal
    });
  }

  async function runDaily(reason = "scheduled", options = {}) {
    if (!cloud.enabled() || !cloud.status().active) return { skipped: true, reason: "license-inactive" };
    if (!cloud.hasFeature("backup")) return { skipped: true, reason: "feature-disabled" };
    const localDate = localDateStamp();
    invalidateContext();
    const key = contextKey();
    const state = readState().contexts?.[key] || {};
    if (!options.force && state.lastSuccessfulDate === localDate && state.lastBackupIdentity?.ledgerGeneration === currentLedgerGeneration()
      && [1, 2].includes(state.lastBackupIdentity.amountFormatVersion) && Number.isSafeInteger(state.lastBackupIdentity.revision)) {
      return { skipped: true, reason: "already-uploaded-today" };
    }
    if (activeTask && activeContext?.key === key && !activeContext.controller.signal.aborted) return activeTask;
    const context = { key, generation: currentLedgerGeneration(), controller: new AbortController() };
    activeContext = context;
    const writeContext = (patch) => {
      assertContext(context);
      const saved = readState();
      writeState({ contexts: { ...(saved.contexts || {}), [key]: { ...(saved.contexts?.[key] || {}), ...patch } }, ...patch, contextKey: key });
    };
    activeTask = (async () => {
      let prepared;
      try {
        onProgress({ phase: "preparing", percent: 0 });
        const health = await databaseHealthCheck();
        assertContext(context);
        if (!health?.ok) throw new Error(`数据库健康检查未通过：${(health?.issues || []).join("；")}`);
        const local = await createLocalBackup(`cloud-${reason}`, { force: options.force === true });
        assertContext(context);
        if (!local?.path || !fs.existsSync(local.path)) throw new Error("未能创建本地数据库备份。");
        if (!context.generation || !local.identity || local.identity.ledgerGeneration !== context.generation) {
          throw Object.assign(new Error('本地备份不属于当前账本，未上传或登记成功。'), { code: 'BACKUP_LEDGER_CHANGED' });
        }
        prepared = await prepareEncryptedBackup(local.path, health.schemaVersion, context);
        const result = await uploadPrepared(prepared, localDate, context);
        writeContext({ lastSuccessfulDate: localDate, lastSuccessfulAt: new Date().toISOString(), lastError: "", lastBackupId: result.backup?.id || result.uploadId || "",
          lastBackupIdentity: local.identity });
        onProgress({ phase: "complete", percent: 100, result });
        return { skipped: false, localBackupPath: local.path, ...result };
      } catch (error) {
        assertContext(context);
        if (context.key === contextKey() && !context.controller.signal.aborted) {
          writeContext({ lastAttemptAt: new Date().toISOString(), lastError: error.message || String(error) });
          onProgress({ phase: "error", message: error.message || String(error) });
        }
        throw error;
      } finally {
        try {
          if (prepared?.compressedPath) fs.rmSync(prepared.compressedPath, { force: true });
        } catch (error) {
          console.warn("[cloud-backup] Temporary backup cleanup failed:", error?.code || "CLEANUP_FAILED");
        } finally {
          try { prepared?.key?.fill(0); }
          finally { if (activeContext === context) { activeTask = null; activeContext = null; } }
        }
      }
    })();
    return activeTask;
  }

  async function list() {
    if (!cloud.status().active) return { backups: [], usedBytes: 0, committedBytes: 0, reservedBytes: 0, occupiedBytes: 0, quotaBytes: 0 };
    if (!cloud.hasFeature("backup")) return { backups: [], usedBytes: 0, committedBytes: 0, reservedBytes: 0, occupiedBytes: 0, quotaBytes: 0, featureDisabled: true };
    return cloud.request(`/v1/backups?installId=${encodeURIComponent(cloud.device.installId)}`);
  }

  async function restoreFromResponse(response, label, guard = {}) {
    guard.assertContext?.();
    fs.mkdirSync(tempRoot, { recursive: true });
    const target = path.join(tempRoot, `restore-${process.pid}-${Date.now()}.sqlite`);
    let declaredBytes;
    try { declaredBytes = declaredBackupBytes(response, maxOriginalBytes); }
    catch (error) { await response.body?.cancel().catch(() => {}); throw error; }
    let receivedBytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > declaredBytes || receivedBytes > maxOriginalBytes) {
          const error = new Error("云备份下载大小超过服务器声明值。");
          error.code = "CLOUD_BACKUP_SIZE_MISMATCH";
          callback(error);
          return;
        }
        callback(null, chunk);
      }
    });
    let restoreResult, restoreError, cleanupWarning, replacementStarted = false, locallyCommitted = false;
    try {
      await pipeline(Readable.fromWeb(response.body, { signal: guard.signal }), limiter, fs.createWriteStream(target), { signal: guard.signal });
      guard.assertContext?.();
      if (receivedBytes !== declaredBytes) {
        const error = new Error("云备份下载大小与服务器声明值不一致。");
        error.code = "CLOUD_BACKUP_SIZE_MISMATCH";
        throw error;
      }
      await guard.afterDownload?.();
      guard.assertContext?.();
      try {
        restoreResult = await restoreDatabaseFile(target, { reason: label, assertContext: guard.assertContext,
          beforeReplace: async (...args) => { const proof = await guard.beforeReplace?.(...args); replacementStarted = true; return proof; } });
      } catch (error) {
        if (error?.outcome !== 'committed') {
          error.outcome ||= replacementStarted ? 'unknown' : 'not-committed';
          throw error;
        }
        // The replacement already committed. A failed worker restart is a
        // follow-up failure, never permission to apply this backup again.
        restoreResult = { ...(error.committedResult || { restored: true, operationId: error.operationId }),
          postCommitWarning: { code: String(error.code || 'CLOUD_RESTORE_RUNTIME_REFRESH_REQUIRED'),
            message: '账本已恢复，运行环境刷新尚未完成，请等待软件刷新或重新启动。' } };
      }
      locallyCommitted = true;
      await guard.afterReplace?.({ outcome: 'committed', result: restoreResult });
    } catch (error) {
      restoreError = error;
      if (locallyCommitted) {
        restoreError.outcome = 'committed'; restoreError.committedResult = restoreResult;
      } else if (restoreError?.outcome === 'unknown') {
        try { await guard.afterReplace?.({ outcome: 'unknown', error: restoreError }); }
        catch (notificationError) {
          notificationError.outcome = 'unknown'; notificationError.operationId ||= restoreError.operationId;
          notificationError.cause ||= restoreError; restoreError = notificationError;
        }
      }
    } finally {
      try { fs.rmSync(target, { force: true }); }
      catch (error) {
        cleanupWarning = { code: 'CLOUD_RESTORE_TEMP_CLEANUP_PENDING', causeCode: String(error?.code || 'CLEANUP_FAILED'),
          message: '下载临时文件暂未清理，已保留供后续清理。', path: target };
      }
    }
    // Replacement owns the commit result. Temporary-file cleanup must neither
    // hide a committed restore nor replace its original failure with EBUSY.
    if (restoreError) {
      if (cleanupWarning && typeof restoreError === 'object') restoreError.cleanupWarning = cleanupWarning;
      throw restoreError;
    }
    return cleanupWarning ? { ...restoreResult, cleanupWarning } : restoreResult;
  }

  async function restore(backupId, guard = {}) {
    guard.assertContext?.();
    if (!cloud.hasFeature("backup")) throw new Error("当前卡密未包含云备份功能。");
    const response = await cloud.request(`/v1/backups/${encodeURIComponent(backupId)}/download?installId=${encodeURIComponent(cloud.device.installId)}`, {
      raw: true, headers: capabilityHeaders(), timeoutMs: 5 * 60 * 1000,
      bodyTimeoutMs: response => backupDownloadBudget(declaredBackupBytes(response, maxOriginalBytes)), signal: guard.signal });
    return restoreFromResponse(response, `cloud-backup-${backupId}`, guard);
  }

  function restoreUrl(entry, action) {
    const v3 = entry.format === 'BMRESTORE-V3';
    const url = new URL(v3 ? `/v1/restores/v3/${action}` : `/v1/restores/${encodeURIComponent(entry.token)}/${action}`, entry.apiBaseUrl);
    if (!new Set(['https:', ...(['127.0.0.1', 'localhost'].includes(url.hostname) ? ['http:'] : [])]).has(url.protocol)) throw new Error('恢复包服务地址不安全。');
    return url;
  }

  function restoreHeaders(entry) {
    return { ...capabilityHeaders(), ...(entry.format === 'BMRESTORE-V3' ? { Authorization: `Bearer ${entry.token}` } : {}),
      ...(entry.claimId ? { 'x-restore-claim-id': entry.claimId } : {}) };
  }

  async function restorePost(entry, action, body = undefined) {
    const response = await fetch(restoreUrl(entry, action), { method: 'POST', headers: { ...restoreHeaders(entry), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(15000) });
    const payload = await readBoundedErrorPayload(response);
    if (!response.ok) throw Object.assign(new Error(payload.error?.message || '恢复包完成确认失败。'), { code: payload.error?.code || 'CLOUD_RESTORE_CONFIRMATION_FAILED' });
    if (payload.ok !== true) throw Object.assign(new Error('云端恢复确认响应无效。'), { code: 'CLOUD_RESTORE_RESPONSE_INVALID' });
    return payload;
  }

  async function finishRestoreConfirmation(entry, guard = {}) {
    guard.assertContext?.();
    if (entry.localState !== 'restored') {
      const committed = require('./shared/maintenance-journal').readOperations(entry.databasePath)
        .find(row => row.kind === 'restore' && row.reason === entry.reason && row.stage === 'committed');
      if (!committed) throw Object.assign(new Error('本机尚未证明该恢复已经提交；未消费云端恢复凭据，也未再次覆盖账本。'), { code: 'CLOUD_RESTORE_COMMIT_UNCONFIRMED' });
      entry = { ...entry, localState: 'restored', operationId: committed.id };
      saveConfirmation(entry);
    }
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        guard.assertContext?.();
        await restorePost(entry, 'complete');
        removeConfirmation(entry.id);
        return { id: entry.id, backupId: entry.backupId, status: 'confirmed', message: '账本已恢复，云端确认已完成。' };
      } catch (error) { lastError = error; }
    }
    try { saveConfirmation({ ...entry, errorCode: lastError?.code || 'CLOUD_RESTORE_CONFIRMATION_FAILED' }); } catch (_error) { /* The pre-replacement encrypted record remains retryable. */ }
    return confirmationStatus(entry, lastError);
  }

  async function retryRestoreConfirmation(id, guard = {}) {
    guard.assertContext?.();
    const entry = readConfirmations().find(row => row.id === id);
    if (!entry) throw Object.assign(new Error('未找到待确认的恢复任务。'), { code: 'CLOUD_RESTORE_CONFIRMATION_NOT_FOUND' });
    return finishRestoreConfirmation(entry, guard);
  }

  async function restorePackage(filePath, guard = {}) {
    guard.assertContext?.();
    if (fs.statSync(filePath).size > 64 * 1024) throw new Error('恢复包文件过大。');
    const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!new Set(['BMRESTORE-V1', 'BMRESTORE-V2', 'BMRESTORE-V3']).has(payload.format) || !payload.apiBaseUrl || !payload.token) throw new Error('恢复包格式无效。');
    const id = crypto.randomUUID();
    let entry = { id, format: payload.format, apiBaseUrl: String(payload.apiBaseUrl), token: String(payload.token), backupId: String(payload.backupId || ''),
      createdAt: new Date().toISOString(), localState: 'awaiting-local-commit', reason: `seller-restore-${payload.backupId || 'package'}-${id}`,
      databasePath: String(options.getDatabasePath?.() || path.join(userDataPath, 'business-manager.sqlite')) };
    const controller = new AbortController();
    const signal = guard.signal ? AbortSignal.any([controller.signal, guard.signal]) : controller.signal;
    let timeout = setTimeout(() => controller.abort(new Error('restore-download-timeout')), 5 * 60 * 1000);
    let renewalTimer = null, renewalFlight = null, leaseExpiresAt = 0, phase = 'downloading', stopped = false, replacing = false, persisted = false, locallyRestored = false, committedResult;
    const renew = () => {
      if (!entry.claimId) return Promise.resolve();
      if (renewalFlight) return renewalFlight;
      const promise = (async () => {
        const result = await restorePost(entry, 'renew', { phase });
        const expiry = Date.parse(result.claimExpiresAt), limit = Date.parse(result.claimLimitAt);
        if (!Number.isFinite(expiry) || expiry <= Date.now() || limit !== Date.parse(entry.claimLimitAt) || expiry > limit) throw new Error('恢复续租响应无效。');
        leaseExpiresAt = expiry;
      })();
      renewalFlight = promise;
      return promise.finally(() => { if (renewalFlight === promise) renewalFlight = null; });
    };
    const scheduleRenewal = () => {
      if (stopped || !entry.claimId) return;
      renewalTimer = setTimeout(async () => {
        try { await renew(); } catch (_error) { /* A transient failure does not invalidate a still-live lease. */ }
        scheduleRenewal();
      }, options.restoreRenewIntervalMs || 2 * 60 * 1000);
    };
    const assertRestoreContext = () => {
      guard.assertContext?.();
      if (!replacing && entry.claimId && (Date.now() >= leaseExpiresAt || Date.now() >= Date.parse(entry.claimLimitAt))) throw Object.assign(new Error('恢复租约已过期，尚未替换本机账本。'), { code: 'RESTORE_CLAIM_EXPIRED' });
    };
    try {
      const response = await fetch(restoreUrl(entry, 'download'), { headers: restoreHeaders(entry), redirect: 'error', signal });
      guard.assertContext?.();
      if (!response.ok) {
        const result = await readBoundedErrorPayload(response);
        throw Object.assign(new Error(result.error?.message || '恢复包下载失败。'), { code: result.error?.code || 'CLOUD_RESTORE_DOWNLOAD_FAILED' });
      }
      let declaredBytes;
      try { declaredBytes = declaredBackupBytes(response, maxOriginalBytes); }
      catch (error) { await response.body?.cancel().catch(() => {}); throw error; }
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(new Error('restore-download-timeout')), backupDownloadBudget(declaredBytes));
      const claimId = response.headers.get('x-restore-claim-id');
      if (claimId) {
        const claimLimitAt = response.headers.get('x-restore-claim-limit-at');
        leaseExpiresAt = Date.parse(response.headers.get('x-restore-claim-expires-at'));
        if (entry.format !== 'BMRESTORE-V3' || !/^[a-f0-9-]{36}$/i.test(claimId) || !Number.isFinite(leaseExpiresAt)
          || leaseExpiresAt <= Date.now() || !Number.isFinite(Date.parse(claimLimitAt)) || Date.parse(claimLimitAt) < leaseExpiresAt) {
          await response.body?.cancel().catch(() => {}); throw new Error('恢复租约响应无效。');
        }
        entry = { ...entry, claimId, claimLimitAt };
        scheduleRenewal();
      }
      const result = await restoreFromResponse(response, entry.reason, { ...guard, signal, assertContext: assertRestoreContext,
        afterDownload: async () => {
          clearTimeout(timeout);
          phase = 'installing';
          if (renewalFlight) await renewalFlight.catch(() => {});
          await renew();
          if (entry.format !== 'BMRESTORE-V1') { saveConfirmation(entry); persisted = true; }
          await guard.afterDownload?.();
        },
        beforeReplace: async (...args) => { assertRestoreContext(); const proof = await guard.beforeReplace?.(...args); replacing = true; return proof; },
        afterReplace: async observation => {
          if (observation.outcome === 'committed') {
            locallyRestored = true; committedResult = observation.result;
            entry = { ...entry, localState: 'restored', operationId: committedResult?.operationId || '', databasePath: committedResult?.path || entry.databasePath };
          }
          await guard.afterReplace?.(observation);
        }
      });
      locallyRestored = true; committedResult = result;
      if (entry.format === 'BMRESTORE-V1') return result;
      entry = { ...entry, localState: 'restored', operationId: result?.operationId || '', databasePath: result?.path || entry.databasePath };
      try { saveConfirmation(entry); } catch (error) { return { ...result, restoreConfirmation: confirmationStatus(entry, error) }; }
      const restoreConfirmation = await finishRestoreConfirmation(entry);
      return { ...result, restoreConfirmation };
    } catch (error) {
      if (locallyRestored) {
        if (persisted) { try { saveConfirmation(entry); } catch (_error) { /* The durable local journal can prove commit on retry. */ } }
        error.outcome = 'committed';
        error.committedResult = { ...committedResult, restored: true,
          ...(persisted ? { restoreConfirmation: confirmationStatus(entry, error) } : {}) };
      } else if (error?.outcome === 'unknown' || replacing && error?.outcome !== 'not-committed') {
        // Keep the pre-replacement encrypted claim until the local journal can
        // establish the result. Retrying confirmation never repeats restore.
        error.outcome = 'unknown';
        if (persisted) error.restoreConfirmation = confirmationStatus(entry, error);
      } else if (persisted) { try { removeConfirmation(entry.id); } catch (_error) {} }
      throw error;
    } finally {
      stopped = true;
      clearTimeout(timeout); clearTimeout(renewalTimer);
      controller.abort();
      if (renewalFlight) await renewalFlight.catch(() => {});
    }
  }

  return { runDaily, list, restore, restorePackage, pendingRestoreConfirmations, retryRestoreConfirmation, invalidateContext,
    cancelActive: () => activeContext?.controller.abort(), status: () => ({ ...(readState().contexts?.[contextKey()] || {}), restoreConfirmations: pendingRestoreConfirmations() }) };
}

module.exports = { CLOUD_BACKUP_FORMAT, CLOUD_CHUNK_BYTES, DEFAULT_MAX_BACKUP_ORIGINAL_BYTES, backupDownloadBudget, createCloudBackupService };
