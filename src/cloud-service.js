const { utcTimestamp } = require("./shared/utc-time");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { validateSecurityQuestion, validateSecurityAnswer } = require("./shared/account-recovery");

const CLOUD_JSON_MAX_BYTES = 2 * 1024 * 1024;
const CLOUD_ERROR_MAX_BYTES = 256 * 1024;
const DASHBOARD_REQUEST_MAX_BYTES = 1900 * 1024;
const DASHBOARD_DEVICE_PATHS = new Set([
  "/v1/dashboard/provision",
  "/v1/dashboard/generation",
  "/v1/dashboard/sync/batch",
  "/v1/dashboard/heartbeat"
]);

const LICENSE_AUTHORIZATION_ERRORS = new Set([
  "LICENSE_REQUIRED",
  "LICENSE_EXPIRED",
  "LICENSE_REVOKED"
]);
const DEVICE_AUTHORIZATION_ERRORS = new Set([
  "DEVICE_REVOKED",
  "DEVICE_NOT_ACTIVE",
  "DEVICE_KEY_MISMATCH",
  "DEVICE_PROOF_INVALID",
  "DEVICE_LIMIT_REACHED",
  "DEVICE_TRANSFER_COOLDOWN",
  "DEVICE_IDENTITY_RECOVERY_REQUIRED"
]);
const AUTHORIZATION_GATE_ERRORS = new Set([
  ...LICENSE_AUTHORIZATION_ERRORS,
  ...DEVICE_AUTHORIZATION_ERRORS
]);
const DEFINITIVE_LICENSE_ERRORS = new Set([
  "ACCOUNT_SUSPENDED",
  ...AUTHORIZATION_GATE_ERRORS
]);

function authorizationResult(state, code = "", message = "") {
  return {
    state: String(state || "login-required"),
    code: String(code || ""),
    message: String(message || "")
  };
}

function authorizationDetail(error = {}) {
  const detail = error?.detail && typeof error.detail === "object" ? error.detail : {};
  const result = {};
  if (detail.availableAt || detail.retryAt) result.retryAt = String(detail.availableAt || detail.retryAt);
  if (detail.serverTime) result.serverTime = String(detail.serverTime);
  if (Number.isFinite(Number(detail.cooldownSeconds))) result.cooldownSeconds = Math.max(0, Number(detail.cooldownSeconds));
  if (Number.isFinite(Number(detail.sequenceInWindow))) result.sequenceInWindow = Math.max(0, Number(detail.sequenceInWindow));
  if (Number.isFinite(Number(detail.windowCount))) result.windowCount = Math.max(0, Number(detail.windowCount));
  return result;
}

function authorizationFailure(error = {}) {
  const code = String(error?.code || "").trim().toUpperCase();
  if (code === "ACCOUNT_SUSPENDED") {
    return authorizationResult("login-required", code, error?.message || "云账号已停用，请切换账号或联系服务方。");
  }
  if (!AUTHORIZATION_GATE_ERRORS.has(code)) return null;
  return {
    ...authorizationResult(
      DEVICE_AUTHORIZATION_ERRORS.has(code) ? "device-action-required" : "license-required",
      code,
      error?.message || (code === "LICENSE_REQUIRED" ? "请先兑换有效卡密。" : "当前云授权需要处理。")
    ),
    ...authorizationDetail(error)
  };
}

function authorizationReason(code, fallback = "") {
  const reasons = {
    LICENSE_REQUIRED: "missing",
    LICENSE_EXPIRED: "license-expired",
    LICENSE_REVOKED: "inactive",
    DEVICE_REVOKED: "device-revoked",
    DEVICE_NOT_ACTIVE: "device-not-active",
    DEVICE_KEY_MISMATCH: "device-key-mismatch",
    DEVICE_PROOF_INVALID: "device-proof-invalid",
    DEVICE_LIMIT_REACHED: "device-limit-reached",
    DEVICE_TRANSFER_COOLDOWN: "device-transfer-cooldown",
    DEVICE_IDENTITY_RECOVERY_REQUIRED: "device-identity-recovery-required",
    ENTITLEMENT_ACCOUNT_MISMATCH: "account-mismatch"
  };
  return reasons[String(code || "")] || String(fallback || "invalid");
}

function isCloudAuthorizationGateError(error) {
  return AUTHORIZATION_GATE_ERRORS.has(String(error?.code || "").trim().toUpperCase());
}

function isDefinitiveCloudAuthorizationError(error) {
  return DEFINITIVE_LICENSE_ERRORS.has(String(error?.code || "").trim().toUpperCase());
}

class CloudServiceError extends Error {
  constructor(code, message, status = 400, detail = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

async function readBoundedResponseBytes(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value || []);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CloudServiceError("CLOUD_RESPONSE_TOO_LARGE", "云服务响应超过安全大小限制。", 502);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function readBoundedJson(response, maxBytes) {
  const bytes = await readBoundedResponseBytes(response, maxBytes);
  if (!bytes.length) return {};
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (_error) {
    throw new CloudServiceError("CLOUD_RESPONSE_INVALID", "云服务返回了无效 JSON。", 502);
  }
}

function rawResponseWithDeadline(response, deadline) {
  if (!response.body) {
    deadline.cleanup();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        deadline.checkSession?.();
        const { done, value } = await reader.read();
        deadline.checkSession?.();
        if (done) {
          deadline.cleanup();
          reader.releaseLock();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        deadline.cleanup();
        await reader.cancel(error).catch(() => {});
        try { reader.releaseLock(); } catch (_error) {}
        controller.error(error?.code === "CLOUD_SESSION_CHANGED" ? error : deadline.timedOut()
          ? new CloudServiceError("CLOUD_REQUEST_TIMEOUT", "云服务响应读取超时。", 504)
          : new CloudServiceError("CLOUD_NETWORK_UNAVAILABLE", "云服务响应流中断。", 503));
      }
    },
    async cancel(reason) {
      deadline.cleanup();
      await reader.cancel(reason).catch(() => {});
      try { reader.releaseLock(); } catch (_error) {}
    }
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

function atomicWrite(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, value, { encoding: "utf8", mode: 0o600 });
    const descriptor = fs.openSync(tempPath, "r+");
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch (_cleanupError) {}
    throw error;
  }
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function decodeJsonPart(value) {
  return JSON.parse(Buffer.from(String(value || ""), "base64url").toString("utf8"));
}

function validInstallId(value) {
  return /^[A-Za-z0-9_-]{16,128}$/.test(String(value || ""));
}

function deviceKeyFingerprint(publicJwk) {
  const key = crypto.createPublicKey({ key: publicJwk, format: "jwk" });
  const bytes = key.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(bytes).digest("base64url");
}

function normalizeUsername(value) {
  return String(value || "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

function normalizeRecoveryCode(value) {
  return String(value || "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function passwordPolicy(password) {
  const value = String(password || "");
  if (value.length < 10 || value.length > 128 || !/[A-Za-z]/.test(value) || !/\d/.test(value)) {
    throw new CloudServiceError("CLOUD_PASSWORD_WEAK", "云账号密码至少 10 位，并同时包含字母和数字。", 400);
  }
  return value.normalize("NFKC");
}

function deviceProofMessage(payload = {}) {
  return JSON.stringify({
    installId: String(payload.installId || ""),
    deviceName: String(payload.deviceName || ""),
    platform: String(payload.platform || ""),
    arch: String(payload.arch || ""),
    appVersion: String(payload.appVersion || ""),
    proofTimestamp: String(payload.proofTimestamp || ""),
    proofNonce: String(payload.proofNonce || "")
  });
}

function dashboardDeviceProofMessage(proof = {}) {
  return JSON.stringify({
    method: String(proof.method || "").toUpperCase(),
    pathname: String(proof.pathname || ""),
    installId: String(proof.installId || ""),
    bodyHash: String(proof.bodyHash || ""),
    proofTimestamp: String(proof.proofTimestamp || ""),
    proofNonce: String(proof.proofNonce || "")
  });
}

function deriveSecretVerifier(secret, salt, kdf = "scrypt-v1") {
  const saltBytes = Buffer.from(String(salt || ""), "base64url");
  if (saltBytes.length < 16) throw new CloudServiceError("CLOUD_AUTH_SALT_INVALID", "云账号验证参数无效。", 400);
  if (String(kdf || "scrypt-v1") === "pbkdf2-v1") {
    return new Promise((resolve, reject) => {
      crypto.pbkdf2(secret, saltBytes, 120000, 32, "sha256", (error, derived) => {
        if (error) reject(error);
        else resolve(derived.toString("base64url"));
      });
    });
  }
  return new Promise((resolve, reject) => {
    crypto.scrypt(secret, saltBytes, 32, { N: 16384, r: 8, p: 1 }, (error, derived) => {
      if (error) reject(error);
      else resolve(derived.toString("base64url"));
    });
  });
}

function deriveVerifier(password, salt, kdf = "scrypt-v1") {
  return deriveSecretVerifier(passwordPolicy(password), salt, kdf);
}

function deriveSecurityAnswerVerifier(answer, salt) {
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(String(salt || ''))) {
    throw new CloudServiceError('CLOUD_AUTH_SALT_INVALID', '云账号密保验证参数无效。', 400);
  }
  const domainSalt = Buffer.concat([Buffer.from('cloud-security-answer-v1:'), Buffer.from(salt, 'base64url')]);
  return deriveSecretVerifier(validateSecurityAnswer(answer), domainSalt.toString('base64url'));
}

class ProtectedVault {
  constructor(safeStorage, filePath) {
    this.safeStorage = safeStorage;
    this.filePath = filePath;
    this.readFailure = null;
  }

  available() {
    return Boolean(this.safeStorage?.isEncryptionAvailable?.());
  }

  read() {
    if (!fs.existsSync(this.filePath)) return {};
    if (!this.available()) {
      this.readFailure = "secure-storage-unavailable";
      return {};
    }
    try {
      const encoded = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      const value = JSON.parse(this.safeStorage.decryptString(Buffer.from(String(encoded.payload || ""), "base64")));
      this.readFailure = null;
      return value;
    } catch (_error) {
      this.readFailure = "secure-storage-invalid";
      return {};
    }
  }

  hasStoredPayload() {
    return fs.existsSync(this.filePath);
  }

  version() {
    try {
      const stat = fs.statSync(this.filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch (_error) {
      return "";
    }
  }

  write(value) {
    if (!this.available()) throw new CloudServiceError("CLOUD_SECURE_STORAGE_UNAVAILABLE", "Windows 安全存储不可用，无法保存云账号凭证。", 503);
    const encrypted = this.safeStorage.encryptString(JSON.stringify(value)).toString("base64");
    atomicWrite(this.filePath, `${JSON.stringify({ version: 1, payload: encrypted }, null, 2)}\n`);
  }

  clear() {
    fs.rmSync(this.filePath, { force: true });
  }
}

class CloudService {
  constructor(options = {}) {
    this.config = options.config?.cloud || {};
    this.fetch = options.fetchImpl || global.fetch;
    this.appVersion = options.appVersion || "0.0.0";
    this.platform = options.platform || process.platform;
    this.arch = options.arch || process.arch;
    this.userDataPath = options.userDataPath;
    this.vault = new ProtectedVault(options.safeStorage, path.join(this.userDataPath, "cloud-auth.secure.json"));
    this.restoreVault = new ProtectedVault(options.safeStorage, path.join(this.userDataPath, 'cloud-restore.secure.json'));
    this.statePath = path.join(this.userDataPath, "cloud-device.json");
    this.secure = this.vault.read();
    this.sessionEpoch = 0;
    this.refreshSessionFlight = null;
    this.secureFileVersion = this.vault.version();
    this.identityFailure = null;
    this.deviceCreatedFresh = false;
    this.device = this.readDevice();
    this.validationMode = "active";
    this.validationMessage = "";
    this.lastAuthorizationFailure = null;
    if (this.enabled() && this.vault.available() && !this.identityFailure) {
      try {
        this.ensureDeviceKey();
      } catch (error) {
        if (error?.code !== "DEVICE_IDENTITY_RECOVERY_REQUIRED") throw error;
      }
    }
  }

  enabled() {
    return this.config.required === true;
  }

  hasFeature(feature) {
    if (!this.enabled()) return true;
    const status = this.status();
    return status.active && Array.isArray(status.license?.features) && status.license.features.includes(String(feature || ""));
  }

  configured() {
    return !this.enabled() || Boolean(this.config.apiBaseUrl && this.config.licenseSigningPublicJwk && this.config.backupPublicJwk);
  }

  reloadSecureIfChanged() {
    const version = this.vault.version();
    if (!version || version === this.secureFileVersion) return false;
    const before = JSON.stringify({
      accountId: this.secure.account?.id || "",
      accessToken: this.secure.accessToken || "",
      refreshToken: this.secure.refreshToken || "",
      entitlement: this.secure.entitlement || "",
      dashboard: this.secure.dashboard || null
    });
    const next = this.vault.read();
    this.secureFileVersion = version;
    if (!next || typeof next !== "object") return false;
    if (String(this.secure.account?.id || "") !== String(next.account?.id || "")
      || this.secure.accessToken !== next.accessToken || this.secure.refreshToken !== next.refreshToken) this.sessionEpoch += 1;
    this.secure = next;
    const after = JSON.stringify({
      accountId: this.secure.account?.id || "",
      accessToken: this.secure.accessToken || "",
      refreshToken: this.secure.refreshToken || "",
      entitlement: this.secure.entitlement || "",
      dashboard: this.secure.dashboard || null
    });
    return before !== after;
  }

  secureIdentityHistory() {
    return Boolean(
      this.vault.hasStoredPayload()
      || this.secure.account
      || this.secure.accessToken
      || this.secure.refreshToken
      || this.secure.entitlement
      || this.secure.device
      || this.secure.devicePrivateJwk
      || this.secure.devicePublicJwk
    );
  }

  verifiedEntitlementPayload(token = this.secure.entitlement) {
    if (!token || !this.config.licenseSigningPublicJwk) return null;
    try {
      const parts = String(token).split(".");
      if (parts.length !== 3) return null;
      const header = decodeJsonPart(parts[0]);
      const payload = decodeJsonPart(parts[1]);
      if (header.alg !== "EdDSA" || header.kid !== this.config.licenseSigningKeyId) return null;
      const key = crypto.createPublicKey({ key: this.config.licenseSigningPublicJwk, format: "jwk" });
      const verified = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
      return verified ? payload : null;
    } catch (_error) {}
    return null;
  }

  recoverInstallId() {
    const signed = this.verifiedEntitlementPayload();
    if (validInstallId(signed?.installId)) return String(signed.installId);
    const encryptedMetadataId = this.secure.device?.installId || this.secure.device?.install_id;
    return validInstallId(encryptedMetadataId) ? String(encryptedMetadataId) : "";
  }

  identityRecoveryFailure(message) {
    return authorizationResult(
      "device-action-required",
      "DEVICE_IDENTITY_RECOVERY_REQUIRED",
      message || "本机云设备身份缺失或损坏，请恢复设备身份或联系服务方处理。"
    );
  }

  preserveCorruptDeviceFile() {
    if (!fs.existsSync(this.statePath)) return "";
    const preserved = `${this.statePath}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(this.statePath, preserved, fs.constants.COPYFILE_EXCL);
      return preserved;
    } catch (_error) {
      return "";
    }
  }

  readDevice() {
    const exists = fs.existsSync(this.statePath);
    if (exists) {
      try {
        const value = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
        if (validInstallId(value.installId)) return value;
      } catch (_error) {}
      this.preserveCorruptDeviceFile();
      this.identityFailure = this.identityRecoveryFailure("本机云设备身份文件损坏，原文件已经保留，禁止静默创建新设备。请联系服务方恢复设备身份。");
      return {
        installId: this.recoverInstallId(),
        name: process.env.COMPUTERNAME || "Windows 设备",
        createdAt: "",
        lastTrustedServerTime: ""
      };
    }

    const recoveredInstallId = this.recoverInstallId();
    if (recoveredInstallId) {
      const recovered = {
        identityVersion: 2,
        installId: recoveredInstallId,
        name: this.secure.device?.name || process.env.COMPUTERNAME || "Windows 设备",
        createdAt: this.secure.device?.activated_at || this.secure.device?.activatedAt || new Date().toISOString(),
        lastTrustedServerTime: "",
        recoveredAt: new Date().toISOString()
      };
      atomicWrite(this.statePath, `${JSON.stringify(recovered, null, 2)}\n`);
      return recovered;
    }

    if (this.secureIdentityHistory()) {
      this.identityFailure = this.identityRecoveryFailure("检测到历史云账号凭据，但无法验证原设备标识。为避免重复占用设备名额，系统不会自动创建新设备。");
      return {
        installId: "",
        name: process.env.COMPUTERNAME || "Windows 设备",
        createdAt: "",
        lastTrustedServerTime: ""
      };
    }

    const value = {
      identityVersion: 2,
      installId: crypto.randomBytes(24).toString("base64url"),
      name: process.env.COMPUTERNAME || "Windows 设备",
      createdAt: new Date().toISOString(),
      lastTrustedServerTime: ""
    };
    atomicWrite(this.statePath, `${JSON.stringify(value, null, 2)}\n`);
    this.deviceCreatedFresh = true;
    return value;
  }

  writeDevice() {
    atomicWrite(this.statePath, `${JSON.stringify(this.device, null, 2)}\n`);
  }

  ensureDeviceKey() {
    if (this.identityFailure) throw new CloudServiceError(
      this.identityFailure.code,
      this.identityFailure.message,
      409,
      this.identityFailure
    );
    const privateKeyPresent = Boolean(this.secure.devicePrivateJwk);
    const publicKeyPresent = Boolean(this.secure.devicePublicJwk);
    if (privateKeyPresent !== publicKeyPresent) {
      this.identityFailure = this.identityRecoveryFailure("本机云设备密钥不完整，禁止静默生成替代密钥。请联系服务方恢复或解绑设备。");
      throw new CloudServiceError(this.identityFailure.code, this.identityFailure.message, 409, this.identityFailure);
    }
    if (privateKeyPresent && publicKeyPresent) {
      let fingerprint;
      try {
        fingerprint = deviceKeyFingerprint(this.secure.devicePublicJwk);
        const privateKey = crypto.createPrivateKey({ key: this.secure.devicePrivateJwk, format: "jwk" });
        const publicKey = crypto.createPublicKey({ key: this.secure.devicePublicJwk, format: "jwk" });
        const probe = crypto.randomBytes(32);
        if (!crypto.verify(null, probe, publicKey, crypto.sign(null, probe, privateKey))) {
          throw new Error("device-key-pair-mismatch");
        }
      } catch (_error) {
        this.identityFailure = this.identityRecoveryFailure("本机云设备密钥损坏或不匹配，禁止静默生成替代密钥。请联系服务方恢复或解绑设备。");
        throw new CloudServiceError(this.identityFailure.code, this.identityFailure.message, 409, this.identityFailure);
      }
      if (this.device.keyFingerprint && this.device.keyFingerprint !== fingerprint) {
        this.identityFailure = this.identityRecoveryFailure("本机云设备密钥指纹与设备身份不匹配，禁止继续联网验证。");
        throw new CloudServiceError(this.identityFailure.code, this.identityFailure.message, 409, this.identityFailure);
      }
      if (!this.device.keyFingerprint || Number(this.device.identityVersion || 0) < 2) {
        this.device = { ...this.device, identityVersion: 2, keyFingerprint: fingerprint };
        this.writeDevice();
      }
      return;
    }
    if (!this.deviceCreatedFresh) {
      this.identityFailure = this.identityRecoveryFailure("检测到历史云设备身份，但安全存储中的设备密钥缺失，禁止自动生成新密钥。");
      throw new CloudServiceError(this.identityFailure.code, this.identityFailure.message, 409, this.identityFailure);
    }
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    this.secure = {
      ...this.secure,
      devicePrivateJwk: privateKey.export({ format: "jwk" }),
      devicePublicJwk: publicKey.export({ format: "jwk" })
    };
    this.vault.write(this.secure);
    this.device = {
      ...this.device,
      identityVersion: 2,
      keyFingerprint: deviceKeyFingerprint(this.secure.devicePublicJwk)
    };
    this.writeDevice();
  }

  installPayload() {
    if (this.identityFailure) {
      throw new CloudServiceError(this.identityFailure.code, this.identityFailure.message, 409, this.identityFailure);
    }
    this.ensureDeviceKey();
    const payload = {
      installId: this.device.installId,
      deviceName: this.device.name,
      platform: this.platform,
      arch: this.arch,
      appVersion: this.appVersion,
      proofTimestamp: new Date().toISOString(),
      proofNonce: crypto.randomBytes(24).toString("base64url"),
      devicePublicJwk: this.secure.devicePublicJwk
    };
    const key = crypto.createPrivateKey({ key: this.secure.devicePrivateJwk, format: "jwk" });
    return { ...payload, deviceProof: crypto.sign(null, Buffer.from(deviceProofMessage(payload)), key).toString("base64url") };
  }

  async dashboardRequest(pathname, options = {}) {
    if (!this.secure.accessToken) throw new CloudServiceError("CLOUD_LOGIN_REQUIRED", "请先登录云账号。", 401);
    if (this.identityFailure) {
      throw new CloudServiceError(this.identityFailure.code, this.identityFailure.message, 409, this.identityFailure);
    }
    this.ensureDeviceKey();
    const pathValue = String(pathname || "").trim();
    let canonicalPath;
    try {
      const parsed = new URL(pathValue, "https://dashboard.local");
      canonicalPath = parsed.pathname;
      if (!pathValue.startsWith("/") || !DASHBOARD_DEVICE_PATHS.has(canonicalPath) || parsed.search || parsed.hash) {
        throw new Error("dashboard-path-invalid");
      }
    } catch (_error) {
      throw new CloudServiceError("DASHBOARD_REQUEST_PATH_INVALID", "云端后台设备请求地址无效。", 400);
    }
    const method = String(options.method || "POST").toUpperCase();
    if (method !== "POST") throw new CloudServiceError("DASHBOARD_REQUEST_METHOD_INVALID", "云端后台设备请求方法无效。", 405);
    const candidate = options.json && typeof options.json === "object" && !Array.isArray(options.json) ? options.json : {};
    let payload;
    let payloadJson;
    try {
      payloadJson = JSON.stringify(candidate);
      payload = JSON.parse(payloadJson);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("dashboard-payload-invalid");
    } catch (_error) {
      throw new CloudServiceError("DASHBOARD_REQUEST_PAYLOAD_INVALID", "云端后台设备请求内容无效。", 400);
    }
    const bodyHash = crypto.createHash("sha256").update(payloadJson).digest("base64url");
    const proof = {
      method,
      pathname: canonicalPath,
      installId: String(this.device.installId || ""),
      bodyHash,
      proofTimestamp: new Date().toISOString(),
      proofNonce: crypto.randomBytes(24).toString("base64url")
    };
    if (!validInstallId(proof.installId)) {
      throw new CloudServiceError("DEVICE_IDENTITY_RECOVERY_REQUIRED", "本机云设备身份无效，请恢复设备身份后重试。", 409);
    }
    const key = crypto.createPrivateKey({ key: this.secure.devicePrivateJwk, format: "jwk" });
    const deviceProof = {
      installId: proof.installId,
      bodyHash: proof.bodyHash,
      proofTimestamp: proof.proofTimestamp,
      proofNonce: proof.proofNonce,
      signature: crypto.sign(null, Buffer.from(dashboardDeviceProofMessage(proof)), key).toString("base64url")
    };
    const envelope = { payload, deviceProof };
    if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > DASHBOARD_REQUEST_MAX_BYTES) {
      throw new CloudServiceError("DASHBOARD_REQUEST_TOO_LARGE", "云端后台同步内容超过安全大小限制，请缩小同步批次。", 413);
    }
    return this.request(canonicalPath, {
      ...options,
      auth: true,
      method,
      body: undefined,
      json: envelope
    });
  }

  requestSessionContext() {
    return { epoch: this.sessionEpoch, accountId: String(this.secure.account?.id || "") };
  }

  assertRequestSession(context) {
    if (context && (context.epoch !== this.sessionEpoch || context.accountId !== String(this.secure.account?.id || ""))) {
      throw new CloudServiceError("CLOUD_SESSION_CHANGED", "云账号会话已切换，已停止旧请求，请重试。", 409);
    }
  }

  async request(pathname, options = {}, retry = true, sessionContext = null) {
    const context = sessionContext || (options.auth !== false ? this.requestSessionContext() : null);
    this.assertRequestSession(context);
    if (!this.config.apiBaseUrl) throw new CloudServiceError("CLOUD_NOT_CONFIGURED", "云服务尚未配置。", 503);
    const apiUrl = new URL(this.config.apiBaseUrl);
    if (apiUrl.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(apiUrl.hostname)) {
      throw new CloudServiceError("CLOUD_INSECURE_ENDPOINT", "云服务地址必须使用 HTTPS。", 503);
    }
    const headers = { accept: "application/json", ...(options.headers || {}) };
    if (options.json !== undefined) headers["content-type"] = "application/json";
    const accessToken = this.secure.accessToken;
    if (options.auth !== false && accessToken) headers.authorization = `Bearer ${accessToken}`;
    const controller = new AbortController();
    let timedOut = false;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
    };
    let timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("cloud-request-timeout"));
    }, Math.max(1000, Number(options.timeoutMs || 15000)));
    let response;
    try {
      response = await this.fetch(`${this.config.apiBaseUrl}${pathname}`, {
        method: options.method || "GET",
        headers,
        body: options.body ?? (options.json !== undefined ? JSON.stringify(options.json) : undefined),
        signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
      });
    } catch (error) {
      cleanup();
      this.assertRequestSession(context);
      if (timedOut) throw new CloudServiceError("CLOUD_REQUEST_TIMEOUT", "云服务请求超时。", 504);
      throw new CloudServiceError("CLOUD_NETWORK_UNAVAILABLE", "暂时无法连接云服务，将继续使用有效的离线授权。", 503);
    }
    try { this.assertRequestSession(context); }
    catch (error) {
      cleanup();
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    if (response.status === 401 && retry && options.auth !== false && this.secure.refreshToken) {
      await response.body?.cancel().catch(() => {});
      cleanup();
      this.assertRequestSession(context);
      if (accessToken === this.secure.accessToken) await this.refreshSession(context);
      this.assertRequestSession(context);
      return this.request(pathname, options, false, context);
    }
    if (!response.ok) {
      try {
        const payload = await readBoundedJson(response, CLOUD_ERROR_MAX_BYTES);
        this.assertRequestSession(context);
        throw new CloudServiceError(payload.error?.code || "CLOUD_REQUEST_FAILED", payload.error?.message || `云服务请求失败：${response.status}`, response.status, payload.error?.detail);
      } finally {
        cleanup();
      }
    }
    if (options.raw) {
      if (typeof options.bodyTimeoutMs === 'function') {
        try {
          const duration = Number(options.bodyTimeoutMs(response));
          if (!Number.isSafeInteger(duration) || duration < 1000 || duration > 24 * 60 * 60 * 1000) throw new CloudServiceError('CLOUD_REQUEST_TIMEOUT_INVALID', '云服务下载时限无效。', 400);
          clearTimeout(timer);
          timer = setTimeout(() => { timedOut = true; controller.abort(new Error('cloud-body-timeout')); }, duration);
        } catch (error) { cleanup(); await response.body?.cancel().catch(() => {}); throw error; }
      }
      return rawResponseWithDeadline(response, { cleanup, timedOut: () => timedOut, checkSession: () => this.assertRequestSession(context) });
    }
    try {
      const result = await readBoundedJson(response, CLOUD_JSON_MAX_BYTES);
      this.assertRequestSession(context);
      return result;
    } catch (error) {
      this.assertRequestSession(context);
      if (timedOut) throw new CloudServiceError("CLOUD_REQUEST_TIMEOUT", "云服务响应读取超时。", 504);
      throw error;
    } finally {
      cleanup();
    }
  }

  readRestoreConfirmations() {
    const value = this.restoreVault.read();
    if (this.restoreVault.readFailure) throw new CloudServiceError('CLOUD_RESTORE_STORAGE_UNAVAILABLE', '本机恢复确认凭据无法安全读取，请保留本机数据并重试。', 503);
    return Array.isArray(value.entries) ? value.entries : [];
  }

  writeRestoreConfirmations(entries) {
    if (!Array.isArray(entries) || entries.length > 20) throw new CloudServiceError('CLOUD_RESTORE_STORAGE_FULL', '待确认的恢复任务过多，请先核对已有任务。', 409);
    this.restoreVault.write({ formatVersion: 1, entries });
  }

  saveSession(result, { refreshContext = null } = {}) {
    this.assertRequestSession(refreshContext);
    const session = result?.session || result;
    const nextAccount = result?.account || null;
    const previousAccountId = String(this.secure.account?.id || "");
    const nextAccountId = String(nextAccount?.id || "");
    if (refreshContext && nextAccountId && nextAccountId !== refreshContext.accountId) {
      throw new CloudServiceError("CLOUD_SESSION_CHANGED", "续期账号与原会话不一致，已停止旧请求。", 409);
    }
    if (!refreshContext) this.sessionEpoch += 1;
    const accountChanged = Boolean(nextAccountId && previousAccountId !== nextAccountId);
    const base = accountChanged
      ? (({ entitlement, license, device, dashboard, ...rest }) => rest)(this.secure)
      : this.secure;
    this.secure = {
      ...base,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      accessExpiresAt: session.accessExpiresAt,
      refreshExpiresAt: session.refreshExpiresAt
    };
    if (nextAccount) {
      this.secure.account = nextAccount;
      this.lastAuthorizationFailure = null;
    }
    this.vault.write(this.secure);
  }

  async register(payload = {}) {
    const username = normalizeUsername(payload.username);
    const securityQuestion = validateSecurityQuestion(payload.securityQuestion);
    const securityAnswer = validateSecurityAnswer(payload.securityAnswer);
    passwordPolicy(payload.password);
    const challenge = await this.request("/v1/accounts/register-challenge", { method: "POST", auth: false, json: { username } });
    if (challenge.securityQuestionRequired !== true || challenge.securityAnswerKdf !== 'scrypt-v1') {
      throw new CloudServiceError('CLOUD_SECURITY_UNAVAILABLE', '云服务尚未支持注册密保，请联系服务方更新云服务后再注册。', 409);
    }
    const passwordVerifier = await deriveVerifier(payload.password, challenge.authSalt, challenge.authKdf);
    const securityAnswerVerifier = await deriveSecurityAnswerVerifier(securityAnswer, challenge.authSalt);
    const result = await this.request("/v1/accounts/register", {
      method: "POST", auth: false,
      json: { username, challengeId: challenge.challengeId, authSalt: challenge.authSalt, authKdf: challenge.authKdf || "scrypt-v1", passwordVerifier, securityQuestion, securityAnswerVerifier }
    });
    this.saveSession(result);
    return result;
  }

  async login(payload = {}) {
    const username = normalizeUsername(payload.username);
    const challenge = await this.request("/v1/accounts/login-challenge", { method: "POST", auth: false, json: { username } });
    const passwordVerifier = await deriveVerifier(payload.password, challenge.authSalt, challenge.authKdf);
    const result = await this.request("/v1/accounts/login", { method: "POST", auth: false, json: { username, challengeId: challenge.challengeId, authKdf: challenge.authKdf || "scrypt-v1", passwordVerifier } });
    this.saveSession(result);
    return result;
  }

  async recoveryChallenge(payload = {}) {
    const username = normalizeUsername(payload.username);
    return this.request('/v1/accounts/recovery-challenge', { method: 'POST', auth: false, json: { username } });
  }

  async recover(payload = {}) {
    const username = normalizeUsername(payload.username);
    const method = String(payload.method || 'recovery-code');
    if (!['recovery-code', 'security-answer'].includes(method)) throw new CloudServiceError('RECOVERY_METHOD_INVALID', '请选择密码恢复方式。', 400);
    const authSalt = crypto.randomBytes(24).toString("base64url");
    const passwordVerifier = await deriveVerifier(payload.newPassword, authSalt, "scrypt-v1");
    let credential;
    if (method === 'security-answer') {
      const answer = validateSecurityAnswer(payload.securityAnswer);
      const challenge = await this.recoveryChallenge({ username });
      if (!challenge.configured || challenge.securityAnswerKdf !== 'scrypt-v1') {
        throw new CloudServiceError('CLOUD_SECURITY_UNAVAILABLE', '该账号尚未配置可用的云密保，请使用云恢复码或联系服务方。', 409);
      }
      if (payload.securityQuestion && payload.securityQuestion !== challenge.question) {
        throw new CloudServiceError('CLOUD_SECURITY_CHANGED', '密保问题已变化，请重新查看问题后填写答案。', 409);
      }
      credential = { challengeId: challenge.challengeId, securityAnswerVerifier: await deriveSecurityAnswerVerifier(answer, challenge.authSalt) };
    } else {
      credential = { recoveryCode: normalizeRecoveryCode(payload.recoveryCode) };
    }
    const result = await this.request("/v1/accounts/recover", {
      method: "POST", auth: false,
      json: { username, method, ...credential, authSalt, authKdf: "scrypt-v1", passwordVerifier }
    });
    this.saveSession(result);
    return result;
  }

  async refreshSession(context = this.requestSessionContext()) {
    this.assertRequestSession(context);
    if (!this.secure.refreshToken) throw new CloudServiceError("CLOUD_LOGIN_REQUIRED", "请登录云账号。", 401);
    const refreshToken = this.secure.refreshToken;
    const existing = this.refreshSessionFlight;
    if (existing?.epoch === context.epoch && existing.accountId === context.accountId && existing.refreshToken === refreshToken) return existing.promise;
    const promise = (async () => {
      const result = await this.request("/v1/sessions/refresh", { method: "POST", auth: false, json: { refreshToken } }, false, context);
      this.assertRequestSession(context);
      if (refreshToken !== this.secure.refreshToken) throw new CloudServiceError("CLOUD_SESSION_CHANGED", "云账号凭据已更新，已停止旧请求。", 409);
      this.saveSession(result, { refreshContext: context });
      return result;
    })();
    const flight = { ...context, refreshToken, promise };
    this.refreshSessionFlight = flight;
    try { return await promise; }
    finally { if (this.refreshSessionFlight === flight) this.refreshSessionFlight = null; }
  }

  async changePassword(newPassword, security = {}) {
    const authSalt = crypto.randomBytes(24).toString("base64url");
    const passwordVerifier = await deriveVerifier(newPassword, authSalt, "scrypt-v1");
    const securityFields = security.securityQuestion || security.securityAnswer ? {
      securityQuestion: validateSecurityQuestion(security.securityQuestion),
      securityAnswerVerifier: await deriveSecurityAnswerVerifier(security.securityAnswer, authSalt)
    } : {};
    const result = await this.request("/v1/accounts/change-password", {
      method: "POST",
      json: { authSalt, authKdf: "scrypt-v1", passwordVerifier, ...securityFields }
    }, false); // Temporary sessions cannot refresh until this password change succeeds.
    this.saveSession(result);
    return result;
  }

  verifyEntitlement(token = this.secure.entitlement) {
    if (!token || !this.config.licenseSigningPublicJwk) return { valid: false, reason: "missing" };
    try {
      const payload = this.verifiedEntitlementPayload(token);
      if (!payload || payload.installId !== this.device.installId) return { valid: false, reason: "signature" };
      if (this.secure.account?.id && String(payload.sub || "") !== String(this.secure.account.id)) {
        return { valid: false, reason: "account-mismatch", payload };
      }
      const now = Date.now();
      const lastTrusted = utcTimestamp(this.device.lastTrustedServerTime || 0);
      if (lastTrusted && now + 5 * 60 * 1000 < lastTrusted) return { valid: false, reason: "clock-rollback", payload };
      if (!(Number(payload.exp || 0) * 1000 > now) || !(utcTimestamp(payload.offlineUntil) > now)) return { valid: false, reason: "expired", payload };
      if (!payload.perpetual && !(utcTimestamp(payload.licenseExpiresAt) > now)) return { valid: false, reason: "license-expired", payload };
      if (payload.status !== "active") return { valid: false, reason: "inactive", payload };
      return { valid: true, payload };
    } catch (_error) {
      return { valid: false, reason: "invalid" };
    }
  }

  saveEntitlement(result) {
    this.secure = { ...this.secure, entitlement: result.entitlement, license: result.license, device: result.device };
    this.device.lastTrustedServerTime = result.license?.serverTime || new Date().toISOString();
    this.writeDevice();
    this.vault.write(this.secure);
    this.validationMode = "active";
    this.validationMessage = "";
    this.lastAuthorizationFailure = null;
  }

  async redeem(licenseKey) {
    const result = await this.request("/v1/licenses/redeem", { method: "POST", json: { licenseKey, ...this.installPayload() } });
    this.saveEntitlement(result);
    return result;
  }

  async validateOnline() {
    const context = this.requestSessionContext();
    try {
      const result = await this.request("/v1/licenses/validate", { method: "POST", json: this.installPayload() });
      this.assertRequestSession(context);
      this.saveEntitlement(result);
      return result;
    } catch (error) {
      this.assertRequestSession(context);
      if (["SESSION_EXPIRED", "REFRESH_TOKEN_EXPIRED", "AUTH_REQUIRED"].includes(error.code) && this.verifyEntitlement().valid) {
        this.clearSessionTokens();
        this.validationMode = "offline-grace";
        this.validationMessage = "云账号会话已过期，请在离线期限结束前重新登录。";
      } else if (DEFINITIVE_LICENSE_ERRORS.has(error.code)) {
        this.lastAuthorizationFailure = authorizationFailure(error);
        this.clearEntitlement();
      } else if (this.verifyEntitlement().valid) {
        this.validationMode = "offline-grace";
        this.validationMessage = error.message || "云服务暂时不可用，正在使用本机有效离线授权。";
      }
      throw error;
    }
  }

  async cloudStatus() {
    return this.request("/v1/licenses/status");
  }

  async provisionDashboard() {
    const context = this.requestSessionContext();
    if (!this.secure.accessToken || !this.device?.installId) {
      throw new CloudServiceError("CLOUD_LOGIN_REQUIRED", "请先登录云账号。", 401);
    }
    const liveToken = String(this.secure.dashboard?.liveToken || "") || crypto.randomBytes(32).toString("base64url");
    let result;
    try {
      result = await this.dashboardRequest("/v1/dashboard/provision", {
        method: "POST",
        json: { installId: this.device.installId, liveToken, ledgerProtocolVersion: 1 }
      });
    } catch (error) {
      this.assertRequestSession(context);
      // Keep only a non-sensitive diagnostic marker in the protected vault so
      // the desktop UI can explain a pending/failed setup without persisting
      // API responses, tokens, or other credentials.
      try {
        this.secure = {
          ...this.secure,
          dashboard: {
            ...(this.secure.dashboard || {}),
            lastProvisionErrorCode: String(error?.code || "DASHBOARD_PROVISION_FAILED").slice(0, 80),
            lastProvisionErrorAt: new Date().toISOString()
          }
        };
        this.vault.write(this.secure);
      } catch (_storageError) {}
      throw error;
    }
    this.assertRequestSession(context);
    this.secure = {
      ...this.secure,
      dashboard: {
        tenantSlug: String(result.tenantSlug || ""),
        dashboardUrl: String(result.dashboardUrl || ""),
        tunnelId: String(result.tunnelId || ""),
        tunnelToken: String(result.tunnelToken || ""),
        liveToken: String(result.liveToken || liveToken),
        lastProvisionErrorCode: "",
        lastProvisionErrorAt: ""
      }
    };
    this.vault.write(this.secure);
    return result;
  }

  async deactivateDevice(deviceId, recoveryCode) {
    const targetId = String(deviceId || "").trim();
    if (!targetId) throw new CloudServiceError("DEVICE_ID_REQUIRED", "请选择需要解绑的旧设备。", 400);
    if (targetId === String(this.secure.device?.id || "")) {
      throw new CloudServiceError("CURRENT_DEVICE_DEACTIVATION_FORBIDDEN", "当前正在使用的设备不能在本机解绑。", 409);
    }
    const remote = await this.cloudStatus();
    const target = Array.isArray(remote?.devices)
      ? remote.devices.find((device) => String(device?.id || "") === targetId)
      : null;
    if (target && String(target.install_id || target.installId || "") === String(this.device.installId || "")) {
      throw new CloudServiceError("CURRENT_DEVICE_DEACTIVATION_FORBIDDEN", "当前正在使用的设备不能在本机解绑。", 409);
    }
    return this.request(`/v1/devices/${encodeURIComponent(targetId)}/deactivate`, { method: "POST", json: { recoveryCode, installId: this.device.installId } });
  }

  clearEntitlement() {
    const { entitlement, license, device, ...rest } = this.secure;
    this.secure = rest;
    this.vault.write(this.secure);
  }

  clearSessionTokens() {
    this.sessionEpoch += 1;
    const { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt, ...rest } = this.secure;
    this.secure = rest;
    this.vault.write(this.secure);
  }

  logout() {
    this.sessionEpoch += 1;
    const devicePrivateJwk = this.secure.devicePrivateJwk;
    const devicePublicJwk = this.secure.devicePublicJwk;
    this.secure = devicePrivateJwk && devicePublicJwk ? { devicePrivateJwk, devicePublicJwk } : {};
    if (Object.keys(this.secure).length) this.vault.write(this.secure);
    else this.vault.clear();
    this.validationMode = "active";
    this.validationMessage = "";
    this.lastAuthorizationFailure = null;
  }

  installationStatus() {
    return {
      id: String(this.device?.installId || ""),
      name: String(this.device?.name || ""),
      createdAt: String(this.device?.createdAt || "")
    };
  }

  dashboardStatus() {
    const value = this.secure.dashboard && typeof this.secure.dashboard === "object" ? this.secure.dashboard : {};
    return {
      enabled: this.config.dashboardEnabled !== false,
      tenantSlug: String(value.tenantSlug || ""),
      dashboardUrl: String(value.dashboardUrl || ""),
      tunnelId: String(value.tunnelId || ""),
      provisioned: Boolean(value.dashboardUrl && value.tunnelId && value.tunnelToken),
      lastProvisionErrorCode: String(value.lastProvisionErrorCode || ""),
      lastProvisionErrorAt: String(value.lastProvisionErrorAt || "")
    };
  }

  status() {
    const installation = this.installationStatus();
    const dashboard = this.dashboardStatus();
    if (!this.enabled()) return {
      enabled: false, required: false, mode: "disabled", active: true,
      authorization: authorizationResult("active"), installation, dashboard, appVersion: this.appVersion
    };
    if (!this.configured()) return {
      enabled: true, required: true, mode: "configuration-error", active: false,
      message: "正式版本缺少云服务配置。",
      authorization: authorizationResult("configuration-error", "CLOUD_NOT_CONFIGURED", "正式版本缺少云服务配置。"),
      installation, dashboard, appVersion: this.appVersion
    };
    if (this.identityFailure) return {
      enabled: true, required: true, mode: "license-invalid", active: false,
      account: this.secure.account || null, license: this.secure.license || null, device: this.secure.device || null,
      reason: "device-identity-recovery-required",
      message: this.identityFailure.message,
      authorization: { ...this.identityFailure },
      installation, dashboard, appVersion: this.appVersion
    };
    if (this.secure.account?.mustChangePassword) return {
      enabled: true, required: true, mode: 'password-change-required', active: false,
      account: this.secure.account, installation, dashboard, appVersion: this.appVersion,
      authorization: authorizationResult('login-required', 'PASSWORD_CHANGE_REQUIRED', '请先设置新的云账号密码。')
    };
    const verified = this.verifyEntitlement();
    if (verified.valid) {
      return {
        enabled: true, required: true, mode: this.validationMode || "active", active: true,
        account: this.secure.account || null, license: verified.payload, device: this.secure.device || null,
        authorization: authorizationResult("active"),
        validationMessage: this.validationMessage || "", cloudLoginRequired: !this.secure.refreshToken, installation, dashboard, appVersion: this.appVersion
      };
    }
    if (!this.secure.account) return {
      enabled: true, required: true, mode: "account-required", active: false,
      authorization: authorizationResult("login-required", "CLOUD_LOGIN_REQUIRED", "请登录云账号。"),
      installation, dashboard, appVersion: this.appVersion
    };
    let authorization = this.lastAuthorizationFailure;
    if (!authorization && verified.reason === "account-mismatch") {
      authorization = authorizationResult("device-action-required", "ENTITLEMENT_ACCOUNT_MISMATCH", "本机授权与当前云账号不匹配，请重新联网验证或切换云账号。");
    }
    if (!authorization && ["expired", "license-expired"].includes(verified.reason)) {
      authorization = authorizationResult("license-required", "LICENSE_EXPIRED", "当前卡密或离线授权已经过期，请续费后兑换新卡密。");
    }
    if (!authorization && verified.reason === "inactive") {
      authorization = authorizationResult("license-required", "LICENSE_REVOKED", "当前授权已被停用，请联系服务方或兑换新卡密。");
    }
    if (!authorization && this.secure.entitlement) {
      authorization = authorizationResult("device-action-required", "DEVICE_PROOF_INVALID", "本机授权凭证无效，请重新联网验证或处理设备绑定。");
    }
    if (!authorization) authorization = authorizationResult("license-required", "LICENSE_REQUIRED", "请先兑换有效卡密。");
    const plainLicenseRequired = authorization.code === "LICENSE_REQUIRED";
    return {
      enabled: true, required: true,
      mode: plainLicenseRequired ? "license-required" : "license-invalid",
      active: false, account: this.secure.account, license: verified.payload || this.secure.license || null,
      device: this.secure.device || null,
      reason: authorizationReason(authorization.code, verified.reason),
      message: authorization.message,
      authorization,
      installation, dashboard, appVersion: this.appVersion
    };
  }

  assertActive() {
    const status = this.status();
    if (!status.active) throw new CloudServiceError("CLOUD_LICENSE_REQUIRED", "请先登录云账号并验证有效卡密。", 403, status);
    return status;
  }

  async initialize() {
    const initial = this.status();
    if (initial.account?.mustChangePassword) return initial;
    if (!this.enabled() || !this.configured() || !this.secure.refreshToken) return initial;
    try {
      await this.validateOnline();
    } catch (error) {
      const offline = this.status();
      if (error.code === "CLOUD_NETWORK_UNAVAILABLE" && offline.active) {
        this.validationMode = "offline-grace";
        this.validationMessage = error.message;
        return this.status();
      }
      if (["SESSION_EXPIRED", "REFRESH_TOKEN_EXPIRED", "AUTH_REQUIRED"].includes(error.code) && offline.active) {
        this.clearSessionTokens();
        this.validationMode = "offline-grace";
        this.validationMessage = "云账号会话已过期，请在离线期限结束前重新登录。";
        return this.status();
      }
      if (DEFINITIVE_LICENSE_ERRORS.has(error.code)) {
        this.clearEntitlement();
      }
      if (this.status().active) {
        this.validationMode = "offline-grace";
        this.validationMessage = "云服务暂时不可用，正在使用本机有效离线授权。";
      }
    }
    return this.status();
  }
}

function createCloudService(options) {
  return new CloudService(options);
}

module.exports = {
  CloudServiceError,
  DEFINITIVE_LICENSE_ERRORS,
  createCloudService,
  dashboardDeviceProofMessage,
  deviceKeyFingerprint,
  deriveVerifier,
  deviceProofMessage,
  isDefinitiveCloudAuthorizationError,
  isCloudAuthorizationGateError
};
