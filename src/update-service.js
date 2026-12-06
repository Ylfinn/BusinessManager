const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  MAX_UPDATE_INSTALLER_BYTES,
  MAX_UPDATE_MANIFEST_BYTES,
  assertUpdateManifest
} = require("./release-manifest");
const { writeJsonAtomic } = require("./update-compatibility");
// Signed release notes may contain 20,000 Chinese characters plus URLs and
// the executable contract. Bound the transport before JSON parsing/signature
// verification; a metadata response is never an installer-sized document.
const MAX_UPDATE_METADATA_BYTES = 256 * 1024;

function compareVersions(left, right) {
  const normalizeNumeric = (value) => String(value || "0").replace(/^0+(?=\d)/, "");
  const compareNumeric = (leftValue, rightValue) => {
    const a = normalizeNumeric(leftValue);
    const b = normalizeNumeric(rightValue);
    if (a.length !== b.length) return a.length > b.length ? 1 : -1;
    return a === b ? 0 : (a > b ? 1 : -1);
  };
  const parse = (value) => {
    const normalized = String(value || "0.0.0").trim().replace(/^v/i, "").split("+")[0];
    const separator = normalized.indexOf("-");
    const core = separator >= 0 ? normalized.slice(0, separator) : normalized;
    const prerelease = separator >= 0 ? normalized.slice(separator + 1) : "";
    return {
      core: core.split(".").map(normalizeNumeric),
      prerelease: prerelease ? prerelease.split(".") : []
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.core.length, b.core.length, 3); index += 1) {
    const compared = compareNumeric(a.core[index] || "0", b.core[index] || "0");
    if (compared) return compared;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) return compareNumeric(leftPart, rightPart);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart > rightPart ? 1 : -1;
  }
  return 0;
}

function releaseSignaturePayload(release = {}) {
  return JSON.stringify({
    version: String(release.version || ""),
    channel: String(release.channel || "stable"),
    platform: String(release.platform || "win32"),
    arch: String(release.arch || "x64"),
    notes: String(release.notes || ""),
    minimumSupportedVersion: String(release.minimumSupportedVersion || ""),
    mandatory: Boolean(release.mandatory),
    sha512: String(release.sha512 || ""),
    fileSize: Number(release.fileSize || 0),
    publishedAt: String(release.publishedAt || ""),
    manifestUrl: String(release.manifestUrl || ""),
    installerUrl: String(release.installerUrl || ""),
    ...(release.dataContract?{dataContract:require('./shared/update-data-contract').normalizeDataContract(release.dataContract)}:{})
  });
}

function verifyReleaseSignature(release, publicJwk) {
  if (!publicJwk || !release?.signature) return false;
  const key = crypto.createPublicKey({ key: publicJwk, format: "jwk" });
  const algorithm = publicJwk.kty === "OKP" ? null : "sha256";
  return crypto.verify(
    algorithm,
    Buffer.from(releaseSignaturePayload(release), "utf8"),
    key,
    Buffer.from(String(release.signature), "base64url")
  );
}

function loadUpdateRuntime() {
  try {
    const runtime = require(path.join(__dirname, "..", "vendor", "update-runtime", "node_modules", "electron-updater"));
    return { autoUpdater: runtime.autoUpdater, CancellationToken: runtime.CancellationToken };
  } catch (_error) {
    return { autoUpdater: null, CancellationToken: null };
  }
}

function updateIntegrityError(message) {
  const error = new Error(message);
  error.code = "UPDATE_INTEGRITY_ERROR";
  error.status = 409;
  return error;
}

function updatePublicError(error, code, message, status = 503) {
  if (error?.code === "UPDATE_INTEGRITY_ERROR") return error;
  const failure = new Error(message);
  failure.code = code;
  failure.status = status;
  return failure;
}

function installerFileName(value = "") {
  try {
    const pathname = decodeURIComponent(new URL(String(value)).pathname);
    return path.posix.basename(pathname.replaceAll("\\", "/"));
  } catch (_error) {
    return path.basename(String(value || ""));
  }
}

function trustedUpdateOrigins(config = {}) {
  const origins = new Set();
  for (const value of [config.feedUrl, config.metadataUrl]) {
    try {
      const url = new URL(String(value || ""));
      if (url.protocol === "https:") origins.add(url.origin);
    } catch (_error) {}
  }
  return origins;
}

function assertSignedReleaseContext(release = {}, context = {}) {
  if(release.dataContract)require('./shared/update-data-contract').normalizeDataContract(release.dataContract);
  const expectedChannel = context.channel === "internal" ? "internal" : "stable";
  if (!String(release.version || "").trim()) throw updateIntegrityError("签名更新元数据缺少版本号。");
  if (String(release.channel || "") !== expectedChannel) throw updateIntegrityError("签名更新渠道与当前渠道不一致。");
  if (String(release.platform || "") !== String(context.platform || process.platform)) throw updateIntegrityError("签名更新平台与当前系统不一致。");
  if (String(release.arch || "") !== String(context.arch || process.arch)) throw updateIntegrityError("签名更新架构与当前设备不一致。");
  const shaBytes = Buffer.from(String(release.sha512 || ""), "base64");
  if (shaBytes.length !== 64) throw updateIntegrityError("签名更新元数据缺少有效的 SHA-512。");
  if (!Number.isSafeInteger(Number(release.fileSize)) || Number(release.fileSize) <= 0 || Number(release.fileSize) > MAX_UPDATE_INSTALLER_BYTES) throw updateIntegrityError("签名更新元数据缺少有效的安装包大小。");
  const origins = trustedUpdateOrigins(context.config || {});
  for (const [label, value] of [["清单", release.manifestUrl], ["安装包", release.installerUrl]]) {
    let url;
    try { url = new URL(String(value || "")); } catch (_error) { throw updateIntegrityError(`签名更新${label}地址无效。`); }
    if (url.protocol !== "https:" || !origins.has(url.origin)) throw updateIntegrityError(`签名更新${label}地址不在可信更新域名内。`);
  }
  if (!/\.exe$/i.test(installerFileName(release.installerUrl))) throw updateIntegrityError("签名更新安装包不是 Windows 可执行安装文件。");
  if (installerFileName(release.manifestUrl).toLowerCase() !== "latest.yml") throw updateIntegrityError("签名更新清单文件名无效。");
  return release;
}

function updaterFileInfo(updateInfo = {}, release = {}) {
  const files = Array.isArray(updateInfo.files) ? updateInfo.files : [];
  const expectedName = installerFileName(release.installerUrl).toLowerCase();
  const candidates = files.length ? files : [{
    url: updateInfo.path || "",
    sha512: updateInfo.sha512,
    size: updateInfo.filesize || updateInfo.fileSize || updateInfo.size
  }];
  return candidates.find((file) => installerFileName(file.url || file.path).toLowerCase() === expectedName)
    || candidates.find((file) => String(file.sha512 || "") === String(release.sha512 || ""))
    || null;
}

function assertUpdaterInfoMatchesRelease(updateInfo = {}, release = {}) {
  if (String(updateInfo.version || "") !== String(release.version || "")) throw updateIntegrityError("更新源版本与签名版本不一致。");
  const file = updaterFileInfo(updateInfo, release);
  if (!file) throw updateIntegrityError("更新源清单未包含签名指定的安装包。");
  if (String(file.sha512 || "") !== String(release.sha512 || "")) throw updateIntegrityError("更新源清单的安装包 SHA-512 与签名元数据不一致。");
  const size = Number(file.size || file.fileSize || 0);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_UPDATE_INSTALLER_BYTES) throw updateIntegrityError("更新源清单的安装包大小超出安全限制。");
  if (size !== Number(release.fileSize)) throw updateIntegrityError("更新源清单的安装包大小与签名元数据不一致。");
  return file;
}

const MAX_PERSISTED_MAINTENANCE_STATE_BYTES = 512 * 1024;

async function sha512File(filePath, cancellationToken = null) {
  const hash = crypto.createHash("sha512");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => {
      if (cancellationToken?.cancelled) {
        const error = new Error("更新操作已取消。");
        error.code = "UPDATE_OPERATION_CANCELLED";
        stream.destroy(error);
        return;
      }
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("base64");
}

async function readBoundedResponseBuffer(response, limit) {
  const declared = Number(response?.headers?.get?.("content-length") || 0);
  if (declared > limit) {
    await response?.body?.cancel?.().catch(() => {});
    throw updateIntegrityError("更新清单超过允许的大小限制。");
  }
  if (typeof response?.body?.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value || []);
        total += chunk.length;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw updateIntegrityError("更新清单超过允许的大小限制。");
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock?.();
    }
  }
  if (typeof response?.arrayBuffer === "function") {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > limit) throw updateIntegrityError("更新清单超过允许的大小限制。");
    return buffer;
  }
  if (typeof response?.text === "function") {
    const value = Buffer.from(await response.text(), "utf8");
    if (value.length > limit) throw updateIntegrityError("更新清单超过允许的大小限制。");
    return value;
  }
  return null;
}

function updateFailureGuidance(code = "") {
  const normalized = String(code || "UPDATE_OPERATION_FAILED");
  if (["UPDATE_METADATA_REQUEST_FAILED", "UPDATE_MANIFEST_REQUEST_FAILED", "UPDATE_FEED_REQUEST_FAILED"].includes(normalized)) {
    return { title: "无法连接更新服务", impact: "本次没有开始下载或安装，现有业务数据不受影响。", suggestion: "请检查网络连接后重试；若当前网络受限，可稍后再检查。" };
  }
  if (["UPDATE_METADATA_HTTP_ERROR", "UPDATE_METADATA_INVALID"].includes(normalized)) {
    return { title: "更新服务暂时异常", impact: "软件已停止本次更新，不会使用不完整的版本信息。", suggestion: "请稍后重试；持续出现时请复制诊断编号并联系技术支持。" };
  }
  if (["UPDATE_SIGNATURE_INVALID", "UPDATE_INTEGRITY_ERROR", "UPDATE_FEED_MISMATCH"].includes(normalized)) {
    return { title: "更新安全校验未通过", impact: "安装包已被拒绝，不会执行安装。", suggestion: "请勿手动运行来源不明的安装包，复制诊断编号后联系技术支持。" };
  }
  if (["UPDATE_DOWNLOAD_FAILED", "UPDATE_ENGINE_ERROR"].includes(normalized)) {
    return { title: "更新包下载中断", impact: "未完成的更新不会安装，软件可以继续正常使用。", suggestion: "确认网络稳定和磁盘空间充足后重试下载。" };
  }
  if (normalized === "UPDATE_DATABASE_UNHEALTHY") {
    return { title: "数据库检查未通过", impact: "安装已取消，软件没有退出，也没有覆盖业务数据。", suggestion: "先在数据管理中运行健康检查并导出诊断信息，确认数据库正常后再重试。" };
  }
  if (normalized === "UPDATE_MIGRATION_REPAIR_REQUIRED") {
    return { title: "需要先处理历史迁移", impact: "安装已取消，当前版本和业务数据未被覆盖。", suggestion: "请先打开维护/迁移处理页面，确认历史客户或退货关联后再安装更新。" };
  }
  if (normalized === "UPDATE_MIGRATION_PREFLIGHT_FAILED") {
    return { title: "更新迁移预检未通过", impact: "安装已取消，当前版本和业务数据未被覆盖。", suggestion: "请导出诊断报告并联系技术支持，不要删除数据库或备份。" };
  }
  if (normalized === "UPDATE_BACKUP_FAILED") {
    return { title: "安装前备份失败", impact: "安装已取消，现有版本仍可继续使用。", suggestion: "检查磁盘剩余空间和备份目录权限后重试。" };
  }
  if (["UPDATE_INSTALLER_LAUNCH_TIMEOUT", "UPDATE_INSTALL_PREFLIGHT_FAILED"].includes(normalized)) {
    return { title: "安装程序未能启动", impact: "软件已恢复可用，已验证的更新包会保留以便重试。", suggestion: "关闭可能拦截安装程序的安全软件后重试；持续失败时复制诊断编号。" };
  }
  if (normalized === "UPDATE_EXIT_BUSY") {
    return { title: "软件正在执行其它退出任务", impact: "本次安装尚未开始。", suggestion: "等待当前备份或退出流程完成后再重试。" };
  }
  return { title: "更新操作未完成", impact: "软件已停止本次更新，当前业务数据不受影响。", suggestion: "请重试；持续失败时复制诊断编号并联系技术支持。" };
}

function createUpdateService(options = {}) {
  const app = options.app;
  const dataSchemaCapability=()=>typeof options.dataSchemaCapability==='function' ? options.dataSchemaCapability() : 18;
  const config = options.config?.updates || {};
  const fetchImpl = options.fetchImpl || global.fetch;
  const runtime = loadUpdateRuntime();
  const updater = options.autoUpdater || runtime.autoUpdater;
  const CancellationToken = options.CancellationToken || runtime.CancellationToken;
  const onStatus = typeof options.onStatus === "function" ? options.onStatus : () => {};
  const createLocalBackup = options.createLocalBackup;
  const databaseHealthCheck = options.databaseHealthCheck;
  const preflightUpdate = options.preflightUpdate;
  const prepareUpdateAttempt = options.prepareUpdateAttempt;
  const launchInstaller = options.launchInstaller;
  const waitForWrites = options.waitForWrites || (async () => {});
  const stopMobileServer = options.stopMobileServer || (async () => {});
  const beginInstallExit = options.beginInstallExit || (async () => {});
  const cancelInstallExit = options.cancelInstallExit || (async () => {});
  const isQuitInProgress = options.isQuitInProgress || (() => false);
  const onDiagnostic = typeof options.onDiagnostic === "function" ? options.onDiagnostic : () => {};
  const installLaunchTimeoutMs = Math.max(1000, Number(options.installLaunchTimeoutMs || 8000));
  const isFeatureEnabled = options.isFeatureEnabled || (() => true);
  const currentVersion = app?.getVersion?.() || "0.0.0";
  let downloadedFile = "";
  let installAttemptActive = false;
  let installLaunchTimer = null;
  let activeOperation = null;
  let operationSequence = 0;
  let maintenanceConsent = false;
  const maintenanceStatePath = (() => {
    const configured = String(options.maintenanceStatePath || "").trim();
    if (configured) return path.resolve(configured);
    try {
      const userDataPath = typeof app?.getPath === "function" ? app.getPath("userData") : "";
      return userDataPath ? path.join(path.resolve(userDataPath), "update-maintenance-state.json") : "";
    } catch (_error) {
      return "";
    }
  })();
  let state = {
    enabled: config.enabled === true,
    configured: Boolean(config.feedUrl && config.metadataUrl && config.manifestPublicKeyJwk),
    supported: Boolean(updater),
    packaged: Boolean(app?.isPackaged),
    currentVersion,
    channel: config.channel === "internal" ? "internal" : "stable",
    phase: "idle",
    available: false,
    downloaded: false,
    mandatory: false,
    release: null,
    progress: null,
    message: "",
    source: "system",
    lastCheckedAt: "",
    phaseStartedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    canCancel: false,
    failure: null,
    sourceCompatibility: null,
    maintenance: null,
    rollback: null
  };

  function clearPersistedMaintenanceState() {
    if (!maintenanceStatePath) return;
    try { fs.rmSync(maintenanceStatePath, { force: true }); } catch (_error) {}
  }

  function persistMaintenanceState() {
    if (!maintenanceStatePath) return;
    const rawFilePath = String(downloadedFile || "").trim();
    const filePath = rawFilePath ? path.resolve(rawFilePath) : "";
    if (!filePath || !fs.existsSync(filePath)) {
      const error = new Error("已校验的更新安装包不存在，无法保留维护任务。");
      error.code = "UPDATE_MAINTENANCE_STATE_PERSIST_FAILED";
      throw error;
    }
    const payload = {
      version: 1,
      phase: "maintenance-required",
      downloadedFile: filePath,
      release: state.release,
      sourceCompatibility: state.sourceCompatibility,
      maintenance: state.maintenance,
      savedAt: new Date().toISOString()
    };
    try {
      writeJsonAtomic(maintenanceStatePath, payload);
      const written = JSON.parse(fs.readFileSync(maintenanceStatePath, "utf8"));
      if (written.phase !== payload.phase || path.resolve(String(written.downloadedFile || "")) !== filePath) {
        throw new Error("维护任务状态回读校验失败。");
      }
    } catch (error) {
      clearPersistedMaintenanceState();
      const failure = new Error(`无法持久化更新维护任务：${error?.message || String(error)}`);
      failure.code = "UPDATE_MAINTENANCE_STATE_PERSIST_FAILED";
      throw failure;
    }
  }

  function restorePersistedMaintenanceState() {
    if (!maintenanceStatePath || !fs.existsSync(maintenanceStatePath)) return false;
    try {
      const stat = fs.statSync(maintenanceStatePath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PERSISTED_MAINTENANCE_STATE_BYTES) throw new Error("维护任务状态文件大小无效。");
      const persisted = JSON.parse(fs.readFileSync(maintenanceStatePath, "utf8"));
      const release = persisted?.release;
      const rawFilePath = String(persisted?.downloadedFile || "").trim();
      const filePath = rawFilePath ? path.resolve(rawFilePath) : "";
      if (Number(persisted?.version) !== 1 || persisted?.phase !== "maintenance-required" || !release?.version || !filePath || path.extname(filePath).toLowerCase() !== ".exe") throw new Error("维护任务状态字段无效。");
      if (!verifyReleaseSignature(release, config.manifestPublicKeyJwk)) throw new Error("维护任务中的版本签名无效。");
      if (compareVersions(release.version, app?.getVersion?.() || currentVersion) <= 0) throw new Error("维护任务中的更新版本已安装或更旧。");
      const installerStat = fs.statSync(filePath);
      if (!installerStat.isFile() || installerStat.size !== Number(release.fileSize || 0)) throw new Error("已校验的更新安装包不存在或大小已变化。");
      downloadedFile = filePath;
      state = {
        ...state,
        available: true,
        downloaded: true,
        release,
        source: "system",
        phase: "maintenance-required",
        canCancel: false,
        sourceCompatibility: persisted.sourceCompatibility || null,
        maintenance: persisted.maintenance || { required: true, pendingCount: 0, pendingMigrationKeys: [] },
        message: "上次更新检测到需要人工维护。当前版本和数据库未修改，请进入维护模式处理。"
      };
      return true;
    } catch (_error) {
      clearPersistedMaintenanceState();
      downloadedFile = "";
      return false;
    }
  }

  function resolveChannel() {
    return isFeatureEnabled("updates") && options.cloudChannel?.() === "internal"
      ? "internal"
      : (config.channel === "internal" ? "internal" : "stable");
  }

  function configureUpdaterChannel() {
    if (!updater) return;
    updater.requestHeaders={...(updater.requestHeaders||{}),'x-business-manager-upgrade-protocol':'3','x-business-manager-data-schema':String(dataSchemaCapability())};
    state.channel = resolveChannel();
    updater.channel = "latest";
    updater.setFeedURL({ provider: "generic", url: `${String(config.feedUrl).replace(/\/$/, "")}/${state.channel}` });
  }

  const publish = (patch = {}) => {
    if (patch.phase && patch.phase !== "error" && !Object.prototype.hasOwnProperty.call(patch, "code")) patch.code = "";
    const nextPhase = String(patch.phase || state.phase || "idle");
    const phaseChanged = nextPhase !== state.phase;
    const now = new Date().toISOString();
    state = {
      ...state,
      ...patch,
      phaseStartedAt: phaseChanged ? now : (patch.phaseStartedAt || state.phaseStartedAt),
      updatedAt: now
    };
    onStatus({ ...state });
    return { ...state };
  };

  function beginOperation(kind, source = "manual") {
    if (activeOperation) {
      if (source === "background") return null;
      const error = new Error("已有更新操作正在进行，请等待当前操作完成。");
      error.code = "UPDATE_OPERATION_BUSY";
      error.status = 409;
      throw error;
    }
    const operation = {
      id: ++operationSequence,
      kind,
      source: source === "background" ? "background" : "manual",
      cancelled: false,
      abortController: new AbortController(),
      cancellationToken: CancellationToken ? new CancellationToken() : null
    };
    activeOperation = operation;
    return operation;
  }

  function finishOperation(operation) {
    if (activeOperation === operation) activeOperation = null;
  }

  function operationWasCancelled(operation, error = null) {
    return Boolean(operation?.cancelled || operation?.cancellationToken?.cancelled
      || error?.code === "UPDATE_OPERATION_CANCELLED" || error?.name === "CancellationError");
  }

  function failurePayload(error, fallbackCode, fallbackMessage, action, source) {
    const code = /^UPDATE_[A-Z0-9_]+$/.test(String(error?.code || "")) ? String(error.code) : fallbackCode;
    const message = String(error?.message || fallbackMessage || "更新操作未完成。");
    const guidance = updateFailureGuidance(code);
    const diagnosticId = `UPD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    return {
      code,
      title: guidance.title,
      reason: message,
      impact: guidance.impact,
      suggestion: guidance.suggestion,
      diagnosticId,
      retryAction: action,
      phase: String(state.phase || action || ""),
      source: source === "background" ? "background" : "manual",
      occurredAt: new Date().toISOString()
    };
  }

  function publishFailure(error, fallbackCode, fallbackMessage, action, source, patch = {}) {
    const failure = failurePayload(error, fallbackCode, fallbackMessage, action, source);
    diagnostic("operation-failed", {
      code: failure.code,
      diagnosticId: failure.diagnosticId,
      action,
      source: failure.source,
      message: failure.reason
    });
    return publish({
      phase: "error",
      code: failure.code,
      message: failure.reason,
      source: failure.source,
      canCancel: false,
      progress: null,
      failure,
      ...patch
    });
  }

  function diagnostic(event, details = {}) {
    try {
      onDiagnostic(String(event || "update"), {
        version: String(state.release?.version || ""),
        phase: String(state.phase || ""),
        ...details
      });
    } catch (_error) {}
  }

  function clearInstallLaunchTimer() {
    if (!installLaunchTimer) return;
    clearTimeout(installLaunchTimer);
    installLaunchTimer = null;
  }

  async function restoreAfterInstallFailure(error) {
    clearInstallLaunchTimer();
    installAttemptActive = false;
    if (activeOperation?.kind === "install") finishOperation(activeOperation);
    try { await cancelInstallExit(error); } catch (_cancelError) {}
  }

  function assertAvailable() {
    if (!state.enabled) throw new Error("当前版本未启用在线更新。");
    if (!isFeatureEnabled("updates")) throw new Error("当前卡密未包含在线更新功能。");
    if (!state.configured) throw new Error("正式版本缺少更新服务配置。");
    if (!state.packaged) throw new Error("开发模式不执行安装更新，请在正式安装版中检查更新。");
    if (!state.supported) throw new Error("更新运行时不可用，请重新安装正式版本。");
  }

  async function readUpdateResponse(url, headers, operation, read) {
    const controller = new AbortController();
    const signal = operation?.abortController?.signal
      ? AbortSignal.any([operation.abortController.signal, controller.signal]) : controller.signal;
    let timer;
    let onAbort;
    const abort = new Promise((_, reject) => {
      onAbort = () => {
        const cancelled = operationWasCancelled(operation);
        const error = new Error(cancelled ? "更新检查已取消。" : "读取更新服务超时，请稍后重试。");
        error.code = cancelled ? "UPDATE_OPERATION_CANCELLED" : "UPDATE_REQUEST_TIMEOUT";
        reject(error);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    timer = setTimeout(() => controller.abort(), Number(options.requestTimeoutMs || 15000));
    try {
      return await Promise.race([abort, (async () => {
        const response = await fetchImpl(url, { headers, signal });
        if (signal.aborted) throw Object.assign(new Error("更新请求已停止。"), { code: "UPDATE_OPERATION_CANCELLED" });
        return read(response);
      })()]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async function verifyReleaseManifest(release, operation = null) {
    return readUpdateResponse(release.manifestUrl, { accept: "text/yaml, text/plain" }, operation, async (response) => {
      if (!response?.ok) throw updateIntegrityError(`更新清单读取失败（HTTP ${Number(response?.status || 0)}）。`);
      const buffer = await readBoundedResponseBuffer(response, MAX_UPDATE_MANIFEST_BYTES);
      if (!buffer) return release;
      try {
        assertUpdateManifest(buffer, { version: release.version, installerName: installerFileName(release.installerUrl), sha512: release.sha512, fileSize: release.fileSize });
      } catch (error) { throw updateIntegrityError(error?.message || "更新清单与签名元数据不一致。"); }
      return release;
    });
  }

  async function readSignedMetadata(operation = null) {
    const url = new URL(config.metadataUrl);
    url.searchParams.set("channel", state.channel);
    url.searchParams.set("platform", process.platform);
    url.searchParams.set("arch", process.arch);
    const payload = await readUpdateResponse(url, { accept: "application/json",'x-business-manager-upgrade-protocol':'3','x-business-manager-data-schema':String(dataSchemaCapability()) }, operation, async (response) => {
      if (!response.ok) throw updatePublicError(null, "UPDATE_METADATA_HTTP_ERROR", `更新服务暂时不可用（HTTP ${response.status}）。`, 502);
      try {
        const bytes = await readBoundedResponseBuffer(response, MAX_UPDATE_METADATA_BYTES);
        if (!bytes) throw new Error('Missing update metadata response body.');
        return JSON.parse(bytes.toString('utf8'));
      } catch (error) { throw updatePublicError(error, "UPDATE_METADATA_INVALID", "更新服务返回了无效数据。", 502); }
    });
    if (!payload.available) return null;
    if (!verifyReleaseSignature(payload.release, config.manifestPublicKeyJwk)) throw updatePublicError(null, "UPDATE_SIGNATURE_INVALID", "更新清单签名验证失败，已拒绝下载。", 409);
    const release = assertSignedReleaseContext(payload.release, { channel: state.channel, platform: process.platform, arch: process.arch, config });
    await verifyReleaseManifest(release, operation);
    return release;
  }

  async function verifyDownloadedArtifact(filePath = downloadedFile, operation = null) {
    const target = String(filePath || "");
    if (!target || !state.release) throw updateIntegrityError("更新下载完成后未找到待校验安装包。");
    try {
      const stat = await fs.promises.stat(target);
      if (!stat.isFile() || stat.size !== Number(state.release.fileSize)) throw updateIntegrityError("下载的安装包大小与签名元数据不一致。");
      const digest = await sha512File(target, operation?.cancellationToken);
      if (digest !== String(state.release.sha512 || "")) throw updateIntegrityError("下载的安装包 SHA-512 与签名元数据不一致。");
      downloadedFile = target;
      return target;
    } catch (error) {
      await fs.promises.unlink(target).catch(() => {});
      downloadedFile = "";
      if (error?.code === "UPDATE_OPERATION_CANCELLED") throw error;
      if (error?.code === "UPDATE_INTEGRITY_ERROR") throw error;
      throw updateIntegrityError("无法校验下载的安装包，文件已删除。");
    }
  }

  async function removeDownloadedArtifacts(paths = []) {
    const targets = new Set([downloadedFile, ...(Array.isArray(paths) ? paths : [paths])]
      .map((value) => String(value || "").trim())
      .filter(Boolean));
    downloadedFile = "";
    await Promise.all([...targets].map((target) => fs.promises.unlink(target).catch(() => {})));
  }

  function bindUpdaterEvents() {
    if (!updater || updater.__businessManagerBound) return;
    updater.__businessManagerBound = true;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    configureUpdaterChannel();
    updater.on("checking-for-update", () => publish({
      phase: "checking",
      source: activeOperation?.source || state.source,
      canCancel: Boolean(activeOperation?.kind === "check"),
      message: "正在检查更新..."
    }));
    updater.on("update-not-available", () => {
      if (state.release && state.available) {
        publish({ phase: "error", code: "UPDATE_FEED_MISMATCH", downloaded: false, progress: null, message: "更新源与已签名版本信息不一致，已拒绝继续更新。" });
        return;
      }
      publish({ phase: "idle", available: false, downloaded: false, mandatory: false, release: null, progress: null, canCancel: false, failure: null, message: "当前已是最新版本。" });
    });
    updater.on("download-progress", (progress = {}) => publish({
      phase: "downloading",
      source: activeOperation?.source || "manual",
      canCancel: true,
      failure: null,
      progress: {
        percent: Math.round(Number(progress.percent || 0)),
        transferred: Number(progress.transferred || 0),
        total: Number(progress.total || 0),
        bytesPerSecond: Number(progress.bytesPerSecond || 0)
      },
      message: "正在下载更新..."
    }));
    updater.on("update-downloaded", (info = {}) => {
      downloadedFile = String(info.downloadedFile || "");
      publish({ phase: "verifying", downloaded: false, canCancel: true, progress: { percent: 100 }, message: "更新已下载，正在校验安装包..." });
    });
    updater.on("error", (error) => {
      const failure = updatePublicError(error, "UPDATE_ENGINE_ERROR", "更新组件发生错误，请稍后重试。", 503);
      if (installAttemptActive) {
        restoreAfterInstallFailure(failure).finally(() => {
          publishFailure(failure, failure.code, "安装程序启动失败，软件已恢复可用，可重试安装。", "install", "manual", { downloaded: true });
          diagnostic("installer-launch-failed", { code: failure.code, message: failure.message, installerPath: downloadedFile });
        });
        return;
      }
      if (activeOperation) return;
      publishFailure(failure, failure.code, failure.message, "check", state.source || "manual");
    });
  }

  async function check(options = {}) {
    const source = options.source === "background" ? "background" : "manual";
    assertAvailable();
    if (state.downloaded || installAttemptActive) {
      if (source === "background" && state.downloaded && !installAttemptActive) {
        return publish({ source, canCancel: false, message: "更新安装包已下载并校验，等待安装。" });
      }
      return { ...state };
    }
    const operation = beginOperation("check", source);
    if (!operation) return { ...state };
    configureUpdaterChannel();
    try {
      publish({ phase: "checking", source, canCancel: source === "manual", failure: null, message: "正在验证更新清单...", progress: null });
      const release = await readSignedMetadata(operation);
      if (operationWasCancelled(operation)) {
        return publish({ phase: state.available ? "available" : "idle", source, canCancel: false, failure: null, message: "更新检查已取消。" });
      }
      if (!release || compareVersions(release.version, currentVersion) <= 0) {
        return publish({
          phase: "idle",
          available: false,
          downloaded: false,
          mandatory: false,
          release: null,
          source,
          canCancel: false,
          failure: null,
          lastCheckedAt: new Date().toISOString(),
          message: "当前已是最新版本。"
        });
      }
      const mandatory = Boolean(release.mandatory)
        || Boolean(release.minimumSupportedVersion && compareVersions(currentVersion, release.minimumSupportedVersion) < 0);
      publish({ phase: "available", available: true, downloaded: false, mandatory, release, source, canCancel: source === "manual", failure: null, message: mandatory ? "发现必须安装的更新。" : "发现新版本。" });
      let checkResult;
      try { checkResult = await updater.checkForUpdates(); } catch (error) {
        if (operationWasCancelled(operation, error)) throw Object.assign(new Error("更新检查已取消。"), { code: "UPDATE_OPERATION_CANCELLED" });
        throw updatePublicError(error, "UPDATE_FEED_REQUEST_FAILED", "无法读取更新源，请稍后重试。", 503);
      }
      if (operationWasCancelled(operation)) {
        return publish({ phase: "available", source, canCancel: false, failure: null, message: "更新检查已取消。" });
      }
      if (checkResult?.isUpdateAvailable === false) throw updateIntegrityError("更新源未返回签名元数据声明的强制更新。");
      assertUpdaterInfoMatchesRelease(checkResult?.updateInfo || {}, release);
      return publish({
        phase: "available",
        available: true,
        downloaded: false,
        mandatory,
        release,
        source,
        canCancel: false,
        failure: null,
        lastCheckedAt: new Date().toISOString(),
        message: mandatory ? "发现必须安装的更新。" : "发现新版本。"
      });
    } catch (error) {
      if (operationWasCancelled(operation, error)) {
        return publish({ phase: state.available ? "available" : "idle", source, canCancel: false, failure: null, message: "更新检查已取消。" });
      }
      const failure = /^UPDATE_[A-Z0-9_]+$/.test(String(error?.code || ""))
        ? error
        : updatePublicError(error, "UPDATE_CHECK_FAILED", "检查更新失败，请稍后重试。", 503);
      const failedState = publishFailure(failure, failure.code || "UPDATE_CHECK_FAILED", failure.message, "check", source);
      failure.updateFailure = failedState.failure;
      throw failure;
    } finally {
      finishOperation(operation);
    }
  }

  async function download() {
    assertAvailable();
    if (!state.available) await check({ source: "manual" });
    if (!state.available) return { ...state };
    const operation = beginOperation("download", "manual");
    publish({ phase: "downloading", source: "manual", canCancel: true, failure: null, message: "正在下载更新...", progress: { percent: 0, transferred: 0, total: Number(state.release?.fileSize || 0), bytesPerSecond: 0 } });
    downloadedFile = "";
    let paths = [];
    try {
      paths = await updater.downloadUpdate(operation.cancellationToken || undefined);
      if (operationWasCancelled(operation)) throw Object.assign(new Error("更新下载已取消。"), { code: "UPDATE_OPERATION_CANCELLED" });
      const candidate = downloadedFile || (Array.isArray(paths) ? paths.find((value) => /\.exe$/i.test(String(value))) || paths[0] : "");
      await verifyDownloadedArtifact(candidate, operation);
      if (operationWasCancelled(operation)) throw Object.assign(new Error("更新下载已取消。"), { code: "UPDATE_OPERATION_CANCELLED" });
      return publish({ phase: "downloaded", downloaded: true, source: "manual", canCancel: false, failure: null, progress: { percent: 100, transferred: Number(state.release?.fileSize || 0), total: Number(state.release?.fileSize || 0), bytesPerSecond: 0 }, message: "更新安装包校验通过，等待安装。" });
    } catch (error) {
      await removeDownloadedArtifacts(paths);
      if (operationWasCancelled(operation, error)) {
        return publish({ phase: "available", downloaded: false, source: "manual", canCancel: false, failure: null, progress: null, message: "更新下载已取消，可稍后重新下载。" });
      }
      const failure = updatePublicError(error, "UPDATE_DOWNLOAD_FAILED", "更新下载中断，请重试。", 503);
      const failedState = publishFailure(failure, failure.code || "UPDATE_DOWNLOAD_FAILED", failure.message, "download", "manual", { downloaded: false });
      failure.updateFailure = failedState.failure;
      throw failure;
    } finally {
      finishOperation(operation);
    }
  }

  async function install({ allowManualRepair = false } = {}) {
    assertAvailable();
    if (!state.downloaded) throw new Error("请先下载更新。");
    const operation = beginOperation("install", "manual");
    let exitPrepared = false;
    let attemptPrepared = false;
    let backup;
    try {
      if (!state.release || compareVersions(state.release.version, app?.getVersion?.() || currentVersion) <= 0) {
        clearPersistedMaintenanceState();
        downloadedFile = "";
        state = { ...state, available: false, downloaded: false, mandatory: false, release: null, maintenance: null, sourceCompatibility: null };
        throw updatePublicError(null, "UPDATE_RELEASE_NOT_NEWER", "更新版本已安装或更旧，请重新检查更新。", 409);
      }
      publish({ phase: "verifying-update-package", source: "manual", canCancel: false, failure: null, message: "正在重新校验更新包...", progress: { percent: 100 } });
      const installerPath = await verifyDownloadedArtifact();
      diagnostic("installer-verified", {
        installerPath,
        sha512: String(state.release?.sha512 || ""),
        fileSize: Number(state.release?.fileSize || 0)
      });
      publish({ phase: "waiting-for-writes", source: "manual", canCancel: false, message: "正在等待业务写入完成...", progress: null });
      publish({ phase: "checking-database", source: "manual", canCancel: false, message: "正在检查数据库健康状态..." });
      let health = null;
      if (typeof preflightUpdate === "function") {
        publish({ phase: "preflighting-migration", source: "manual", canCancel: false, message: "正在用数据库副本预检历史迁移..." });
        const compatibility = await preflightUpdate({
          release: state.release,
          installerPath,
          currentVersion,
          health
        });
        const classification = String(compatibility?.classification || "pass");
        if (classification === "manual-repair-required") {
          state = { ...state, sourceCompatibility: compatibility };
          if (!(allowManualRepair && maintenanceConsent)) {
            const maintenanceState = publish({
              phase: "maintenance-required",
              source: "manual",
              downloaded: true,
              canCancel: false,
              maintenance: {
                required: true,
                pendingCount: Number(compatibility?.pendingRepairCounts?.returnAssociations || 0),
                pendingMigrationKeys: Array.isArray(compatibility?.pendingMigrationKeys) ? compatibility.pendingMigrationKeys : [],
                sourceVersion: String(compatibility?.sourceAppVersion || currentVersion),
                schemaVersion: Number(compatibility?.sourceSchemaVersion || 0),
                dataFormat: String(compatibility?.sourceDataFormat || "unknown")
              },
              message: "发现历史数据需要人工确认。当前版本和数据库未修改，请进入维护模式处理。"
            });
            persistMaintenanceState();
            finishOperation(operation);
            return maintenanceState;
          }
          state = { ...state, sourceCompatibility: compatibility };
        }
        if (classification !== "pass" && classification !== "manual-repair-required") {
          const error = new Error("更新前迁移预检未通过。");
          error.code = "UPDATE_MIGRATION_PREFLIGHT_FAILED";
          error.status = 409;
          error.compatibility = compatibility;
          throw error;
        }
        state = { ...state, sourceCompatibility: compatibility };
      }
      await beginInstallExit();
      exitPrepared = true;
      await waitForWrites();
      health = await databaseHealthCheck();
      if (!health?.ok) throw updatePublicError(null, "UPDATE_DATABASE_UNHEALTHY", "数据库健康检查未通过，已取消安装。", 409);
      publish({ phase: "creating-backup", source: "manual", canCancel: false, message: "正在创建更新前本地备份..." });
      backup = await createLocalBackup("before-update", { force: true });
      if (!backup?.path) throw updatePublicError(null, "UPDATE_BACKUP_FAILED", "更新前本地数据库备份失败，已取消安装。", 409);
      diagnostic("pre-update-backup-created", { backupPath: backup.path });
      let attempt = null;
      if (typeof prepareUpdateAttempt === "function") {
        attempt = await prepareUpdateAttempt({
          release: state.release,
          installerPath,
          currentVersion,
          backupPath: backup.path,
          sourceCompatibility: state.sourceCompatibility
        });
        attemptPrepared = Boolean(attempt);
        if (attempt && typeof attempt === "object") state = { ...state, rollback: attempt };
      }
      publish({ phase: "stopping-services", source: "manual", canCancel: false, message: "正在停止后台服务...", localBackupPath: backup.path });
      await stopMobileServer();
      publish({ phase: "launching-installer", source: "manual", canCancel: false, message: "正在启动安装程序...", localBackupPath: backup.path });
      installAttemptActive = true;
      await new Promise((resolve, reject) => {
        setImmediate(() => {
          try {
            if (typeof launchInstaller === "function") {
              Promise.resolve(launchInstaller({
                installerPath,
                release: state.release,
                backupPath: backup.path,
                attempt,
                currentVersion
              })).then(resolve, reject);
            } else {
              updater.quitAndInstall(true, true);
              resolve();
            }
          } catch (error) {
            reject(error);
          }
        });
      });
      installLaunchTimer = setTimeout(() => {
        installLaunchTimer = null;
        if (isQuitInProgress()) return;
        const failure = updatePublicError(null, "UPDATE_INSTALLER_LAUNCH_TIMEOUT", "安装程序没有成功接管退出流程，软件已恢复可用。", 503);
        restoreAfterInstallFailure(failure).finally(() => {
          publishFailure(failure, failure.code, failure.message, "install", "manual", { downloaded: true, localBackupPath: backup?.path || state.localBackupPath || "" });
          diagnostic("installer-launch-timeout", { installerPath: downloadedFile, timeoutMs: installLaunchTimeoutMs });
        });
      }, installLaunchTimeoutMs);
      installLaunchTimer.unref?.();
      diagnostic("installer-launch-requested", {
        installerPath: downloadedFile,
        silent: true,
        forceRunAfter: true,
        backupPath: backup.path
      });
      clearPersistedMaintenanceState();
      return publish({ phase: "installing", source: "manual", canCancel: false, failure: null, message: "安装程序已启动，软件正在安全退出...", localBackupPath: backup.path });
    } catch (error) {
      if (attemptPrepared) clearPersistedMaintenanceState();
      if (exitPrepared) await restoreAfterInstallFailure(error);
      else finishOperation(operation);
      const failure = /^UPDATE_[A-Z0-9_]+$/.test(String(error?.code || ""))
        ? error
        : updatePublicError(error, "UPDATE_INSTALL_PREFLIGHT_FAILED", "更新安装前检查失败，请重试。", 503);
      const retryAction = downloadedFile ? "install" : "download";
      const failedState = publishFailure(failure, failure.code || "UPDATE_INSTALL_PREFLIGHT_FAILED", failure.message || "更新安装前检查失败，请重试。", retryAction, "manual", {
        downloaded: Boolean(downloadedFile),
        localBackupPath: backup?.path || state.localBackupPath || ""
      });
      diagnostic("install-preflight-failed", {
        code: failure.code || "UPDATE_INSTALL_PREFLIGHT_FAILED",
        message: failure.message || String(failure),
        installerPath: downloadedFile,
        backupPath: backup?.path || ""
      });
      failure.updateFailure = failedState.failure;
      throw failure;
    }
  }

  async function cancel() {
    const operation = activeOperation;
    if (!operation || !["check", "download"].includes(operation.kind)) return { ...state };
    operation.cancelled = true;
    try { operation.abortController?.abort(); } catch (_error) {}
    try { operation.cancellationToken?.cancel(); } catch (_error) {}
    return publish({
      source: operation.source,
      canCancel: false,
      message: operation.kind === "download" ? "正在取消更新下载..." : "正在取消更新检查..."
    });
  }

  async function cancelInstall(error = null) {
    if (!installAttemptActive && !["waiting-for-writes", "checking-database", "creating-backup", "stopping-services", "launching-installer", "installing"].includes(state.phase)) {
      return { ...state };
    }
    await restoreAfterInstallFailure(error);
    const failure = updatePublicError(error, "UPDATE_INSTALL_CANCELLED", "更新安装已取消，软件可以继续使用。", 503);
    return publishFailure(failure, failure.code, failure.message, "install", "manual", { downloaded: true });
  }

  async function enterMaintenance() {
    if (state.phase !== "maintenance-required") {
      const error = new Error("当前没有待处理的维护任务。");
      error.code = "UPDATE_MAINTENANCE_NOT_REQUIRED";
      error.status = 409;
      throw error;
    }
    maintenanceConsent = true;
    publish({
      phase: "preparing-maintenance",
      source: "manual",
      canCancel: false,
      message: "正在保留当前版本和数据库快照，并准备打开维护模式..."
    });
    try {
      return await install({ allowManualRepair: true });
    } finally {
      maintenanceConsent = false;
    }
  }

  function cancelMaintenance() {
    if (state.phase !== "maintenance-required" && state.phase !== "preparing-maintenance") return { ...state };
    clearPersistedMaintenanceState();
    return publish({
      phase: "downloaded",
      source: "manual",
      downloaded: true,
      canCancel: false,
      maintenance: null,
      message: "维护处理已稍后进行，当前版本和已校验安装包均保留。"
    });
  }

  function initialize() {
    restorePersistedMaintenanceState();
    if (state.enabled && state.configured && state.supported && state.packaged) bindUpdaterEvents();
    if (state.enabled && !state.packaged) publish({ message: "开发模式不执行自动更新。" });
    return { ...state };
  }

  function assertWritesAllowed() {
    if (state.mandatory) {
      const error = new Error("当前版本低于最低支持版本，请先在“升级与更新”页面安装更新。");
      error.code = "MANDATORY_UPDATE_REQUIRED";
      error.status = 426;
      throw error;
    }
  }

  return { initialize, status: () => ({ ...state }), check, download, install, enterMaintenance, cancelMaintenance, cancel, cancelInstall, assertWritesAllowed };
}

module.exports = {
  MAX_UPDATE_METADATA_BYTES,
  MAX_UPDATE_INSTALLER_BYTES,
  MAX_UPDATE_MANIFEST_BYTES,
  assertSignedReleaseContext,
  assertUpdaterInfoMatchesRelease,
  compareVersions,
  createUpdateService,
  releaseSignaturePayload,
  verifyReleaseSignature
};
