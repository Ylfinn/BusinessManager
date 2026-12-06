import {
  ApiError,
  accountSession,
  addMs,
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  deviceForSession,
  formatLicenseKey,
  hmacSha256,
  json,
  normalizeLicenseKey,
  normalizeRecoveryCode,
  nowIso,
  utcTimestamp,
  utcIso,
  parseJson,
  rateLimit,
  requestIp,
  routeMatch,
  sellerAudit,
  sellerAuditStatement,
  sellerMutationSession,
  sellerSession
} from "./core.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SELLER_DURATION_UNITS = new Set(["day", "month", "year", "permanent", "fixed"]);
const TRANSFER_WINDOW_MS = 24 * 60 * 60 * 1000;

export function transferCooldownSeconds(sequence) {
  const value = Math.max(1, Number(sequence || 1));
  if (value <= 1) return 0;
  if (value === 2) return 5 * 60;
  if (value === 3) return 10 * 60;
  if (value === 4) return 20 * 60;
  if (value === 5) return 30 * 60;
  return 60 * 60;
}

async function currentTransferCooldown(env, accountId, now) {
  const [event, legacy, count] = await env.DB.batch([
    env.DB.prepare(`SELECT MAX(available_at) AS available_at FROM device_transfer_event
      WHERE account_id = ? AND available_at > ?`).bind(accountId, now),
    env.DB.prepare(`SELECT MAX(transfer_available_at) AS available_at FROM device
      WHERE account_id = ? AND status = 'deactivated' AND transfer_available_at > ?`).bind(accountId, now),
    env.DB.prepare(`SELECT COUNT(*) AS count FROM device_transfer_event
      WHERE account_id = ? AND occurred_at > ?`).bind(accountId, addMs(now, -TRANSFER_WINDOW_MS))
  ]);
  const eventAt = event.results?.[0]?.available_at || "";
  const legacyAt = legacy.results?.[0]?.available_at || "";
  const availableAt = [eventAt, legacyAt].filter(Boolean).sort().pop() || "";
  return { availableAt, windowCount: Number(count.results?.[0]?.count || 0) };
}

function transferCooldownError(cooldown, now) {
  return new ApiError("DEVICE_TRANSFER_COOLDOWN", "设备换绑处于冷却期，请稍后重试。", 409, {
    availableAt: cooldown.availableAt,
    serverTime: now,
    cooldownSeconds: Math.max(0, Math.ceil((new Date(cooldown.availableAt).getTime() - new Date(now).getTime()) / 1000)),
    windowCount: cooldown.windowCount
  });
}

function safeJsonArray(value) {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? [...new Set(parsed.map((item) => String(item).trim()).filter(Boolean))].slice(0, 50) : [];
  } catch (_error) {
    return [];
  }
}

function sellerDurationValues(body = {}) {
  const durationMode = String(body.durationUnit || "month");
  if (!SELLER_DURATION_UNITS.has(durationMode)) throw new ApiError("LICENSE_DURATION_INVALID", "卡密期限类型无效。", 400);
  const fixedSource = String(body.fixedExpiresAt || "").trim();
  let fixedExpiresAt = null;
  if (durationMode === "fixed") {
    const parsed = new Date(fixedSource);
    if (!fixedSource || Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
      throw new ApiError("LICENSE_FIXED_EXPIRY_INVALID", "固定到期时间必须晚于当前时间。", 400);
    }
    fixedExpiresAt = parsed.toISOString();
  }
  const durationValue = durationMode === "permanent" || durationMode === "fixed" ? 1 : Number(body.durationValue || 1);
  if (!Number.isInteger(durationValue) || durationValue < 1 || durationValue > 120) {
    throw new ApiError("LICENSE_DURATION_INVALID", "期限数量必须为 1 到 120。", 400);
  }
  return { durationMode, durationUnit: durationMode === "fixed" ? "day" : durationMode, durationValue, fixedExpiresAt };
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

async function verifyInstallPayload(body) {
  const installId = String(body.installId || "").trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(installId)) throw new ApiError("INSTALL_ID_INVALID", "设备安装标识无效。", 400);
  const payload = {
    installId,
    deviceName: String(body.deviceName || "Windows 设备").trim().slice(0, 80),
    platform: String(body.platform || "win32").trim().slice(0, 20),
    arch: String(body.arch || "x64").trim().slice(0, 20),
    appVersion: String(body.appVersion || "").trim().slice(0, 40),
    proofTimestamp: String(body.proofTimestamp || "").trim(),
    proofNonce: String(body.proofNonce || "").trim()
  };
  const publicJwk = body.devicePublicJwk;
  const proof = String(body.deviceProof || "").trim();
  if (!publicJwk || publicJwk.kty !== "OKP" || publicJwk.crv !== "Ed25519" || !publicJwk.x
    || !/^[A-Za-z0-9_-]{32,256}$/.test(proof) || !/^[A-Za-z0-9_-]{24,128}$/.test(payload.proofNonce)) {
    throw new ApiError("DEVICE_PROOF_INVALID", "设备身份凭证无效。", 401);
  }
  const proofTime = new Date(payload.proofTimestamp).getTime();
  if (!Number.isFinite(proofTime) || Math.abs(Date.now() - proofTime) > 5 * 60 * 1000) {
    throw new ApiError("DEVICE_PROOF_EXPIRED", "设备身份凭证已过期。", 401);
  }
  const publicKey = await crypto.subtle.importKey("jwk", publicJwk, { name: "Ed25519" }, false, ["verify"]);
  const verified = await crypto.subtle.verify("Ed25519", publicKey, base64UrlDecode(proof), encoder.encode(deviceProofMessage(payload)));
  if (!verified) throw new ApiError("DEVICE_PROOF_INVALID", "设备身份签名验证失败。", 401);
  return { ...payload, name: payload.deviceName, publicJwk, publicJwkText: JSON.stringify(publicJwk) };
}

function createLicenseOperation(payload) {
  const id = crypto.randomUUID();
  return { id, sql: "EXISTS (SELECT 1 FROM device_nonce WHERE nonce = ? AND operation_id = ?)", binds: [payload.proofNonce, id] };
}

function nonceInsertStatement(env, payload, session, sourceLicense, sourceDevice, operation, keyRow = null) {
  const clauses = [
    `EXISTS (SELECT 1 FROM cloud_session s JOIN account a ON a.id = s.account_id
      WHERE s.id = ? AND s.account_id = ? AND s.revoked_at IS NULL
        AND julianday(s.access_expires_at) > julianday('now')
        AND a.status = ? AND a.status IN ('pending', 'active')
        AND COALESCE(a.must_change_password, 0) = 0)`,
    "ABS(julianday(?) - julianday('now')) <= 5.0 / 1440"
  ];
  const binds = [session.session_id, session.account_id, session.account_status, payload.proofTimestamp];
  if (sourceLicense) {
    clauses.push(`EXISTS (SELECT 1 FROM account_license WHERE account_id = ? AND version = ? AND status = ?
      AND perpetual = ? AND expires_at IS ? AND max_devices = ? AND cloud_quota_bytes = ?
      AND features_json = ? AND update_channel = ?)`);
    binds.push(session.account_id, sourceLicense.version, sourceLicense.status, sourceLicense.perpetual,
      sourceLicense.expires_at, sourceLicense.max_devices, sourceLicense.cloud_quota_bytes, sourceLicense.features_json, sourceLicense.update_channel);
  } else {
    clauses.push("NOT EXISTS (SELECT 1 FROM account_license WHERE account_id = ?)");
    binds.push(session.account_id);
  }
  if (!keyRow) {
    clauses.push(`EXISTS (SELECT 1 FROM account_license WHERE account_id = ? AND status = 'active'
      AND (perpetual = 1 OR julianday(expires_at) > julianday('now')))`);
    binds.push(session.account_id);
  } else {
    clauses.push(`EXISTS (SELECT 1 FROM license_key WHERE id = ? AND key_hash = ? AND status = 'active'
      AND redeemed_at IS NULL AND (fixed_expires_at IS NULL OR julianday(fixed_expires_at) > julianday('now')))`);
    binds.push(keyRow.id, keyRow.key_hash);
  }
  if (sourceDevice) {
    clauses.push(`EXISTS (SELECT 1 FROM device WHERE id = ? AND account_id = ? AND install_id = ?
      AND status = ? AND public_key_jwk = ? AND deactivated_at IS ? AND transfer_available_at IS ?)`);
    binds.push(sourceDevice.id, session.account_id, payload.installId, sourceDevice.status, sourceDevice.public_key_jwk,
      sourceDevice.deactivated_at ?? null, sourceDevice.transfer_available_at ?? null);
  } else {
    clauses.push("NOT EXISTS (SELECT 1 FROM device WHERE account_id = ? AND install_id = ?)");
    binds.push(session.account_id, payload.installId);
  }
  if (!sourceDevice || sourceDevice.status !== 'active') {
    clauses.push(`NOT EXISTS (SELECT 1 FROM device_transfer_event WHERE account_id = ?
      AND julianday(available_at) > julianday('now'))`);
    clauses.push(`NOT EXISTS (SELECT 1 FROM device WHERE account_id = ? AND status = 'deactivated'
      AND julianday(transfer_available_at) > julianday('now'))`);
    binds.push(session.account_id, session.account_id);
  }
  // D1 batch is atomic. Only this server UUID can authorize subsequent writes;
  // an old client nonce cannot satisfy the gate when this INSERT selects no row.
  return env.DB.prepare(`INSERT INTO device_nonce (nonce, expires_at, created_at, operation_id)
    SELECT ?, ?, ?, ? WHERE ${clauses.join(' AND ')}`)
    .bind(payload.proofNonce, addMs(payload.proofTimestamp, 10 * 60 * 1000), nowIso(), operation.id, ...binds);
}

async function assertEntitlementReplyCurrent(env, session, expectedLicense, expectedDevice) {
  const results = await env.DB.batch([
    env.DB.prepare(`SELECT s.revoked_at, s.access_expires_at, a.status AS account_status, a.must_change_password
      FROM cloud_session s JOIN account a ON a.id = s.account_id WHERE s.id = ? AND s.account_id = ?`)
      .bind(session.session_id, session.account_id),
    env.DB.prepare("SELECT * FROM account_license WHERE account_id = ?").bind(session.account_id),
    env.DB.prepare("SELECT * FROM device WHERE id = ? AND account_id = ?").bind(expectedDevice.id, session.account_id)
  ]);
  const account = results[0].results?.[0], license = results[1].results?.[0], device = results[2].results?.[0];
  if (account?.account_status === 'suspended') throw new ApiError('ACCOUNT_SUSPENDED', '云账号已被暂停，请联系服务方。', 403);
  if (!account || !['active', 'pending'].includes(account.account_status) || account.revoked_at
    || !(utcTimestamp(account.access_expires_at) > Date.now())) throw new ApiError('SESSION_EXPIRED', '云账号登录已过期。', 401);
  if (account.must_change_password) throw new ApiError('PASSWORD_CHANGE_REQUIRED', '请先完成密码修改。', 403);
  const fields = ['version', 'status', 'perpetual', 'expires_at', 'max_devices', 'cloud_quota_bytes', 'features_json', 'update_channel'];
  if (!license || license.status !== 'active' || licenseExpired(license)
    || fields.some(field => license[field] !== expectedLicense[field]))
    throw new ApiError('LICENSE_STATE_CHANGED', '授权正在变更，请重新验证。', 409);
  if (!device || device.status !== 'active' || device.install_id !== expectedDevice.install_id
    || device.public_key_jwk !== expectedDevice.public_key_jwk || device.deactivated_at || device.transfer_available_at)
    throw new ApiError('DEVICE_NOT_ACTIVE', '设备状态已变化，请重新验证。', 403);
}


function licenseExpired(row, now = Date.now()) {
  return !row?.perpetual && !(utcTimestamp(row?.expires_at) > now);
}

async function activeLicense(env, accountId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
  const row = await env.DB.prepare("SELECT * FROM account_license WHERE account_id = ?").bind(accountId).first();
  if (!row) throw new ApiError("LICENSE_REQUIRED", "请先兑换有效卡密。", 403);
  if (row.status === "revoked") throw new ApiError("LICENSE_REVOKED", "当前授权已被服务方撤销。", 403);
  if (row.status !== "active") throw new ApiError("LICENSE_REQUIRED", "请先兑换有效卡密。", 403);
  if (licenseExpired(row)) {
    const now = nowIso();
    const updated = await env.DB.prepare(`UPDATE account_license SET status = 'expired', updated_at = ?
      WHERE account_id = ? AND status = 'active' AND version = ? AND perpetual = 0 AND expires_at IS ?
        AND (julianday(expires_at) IS NULL OR julianday(expires_at) <= julianday(?))`).bind(now, accountId, row.version, row.expires_at, now).run();
    if (Number(updated.meta?.changes || 0) !== 1) continue;
    throw new ApiError("LICENSE_EXPIRED", "卡密已经过期，请续费后重新验证。", 403);
  }
  return row;
  }
  throw new ApiError("LICENSE_STATE_CHANGED", "授权正在变更，请重新验证。", 409);
}

export function effectiveLicenseStatusSql(alias = "l") {
  return `CASE WHEN ${alias}.status IS NULL THEN 'unlicensed'
    WHEN ${alias}.status='active' AND ${alias}.perpetual=0
      AND (julianday(${alias}.expires_at) IS NULL OR julianday(${alias}.expires_at)<=julianday('now')) THEN 'expired'
    ELSE ${alias}.status END`;
}

async function prepareDeviceActivation(env, accountId, license, payload, operation, sellerOverride = false) {
  const existing = await env.DB.prepare("SELECT * FROM device WHERE account_id = ? AND install_id = ?").bind(accountId, payload.installId).first();
  const now = nowIso();
  if (existing) {
    if (existing.status === "revoked" && !sellerOverride) throw new ApiError("DEVICE_REVOKED", "当前设备已被撤销。", 403);
    if (existing.status === "deactivated" && !sellerOverride) {
      const cooldown = await currentTransferCooldown(env, accountId, now);
      if (cooldown.availableAt && cooldown.availableAt > now) throw transferCooldownError(cooldown, now);
      const activeCount = Number((await env.DB.prepare("SELECT COUNT(*) AS count FROM device WHERE account_id = ? AND status = 'active' AND id <> ?")
        .bind(accountId, existing.id).first())?.count || 0);
      if (activeCount >= Number(license.max_devices || 1)) throw new ApiError("DEVICE_LIMIT_REACHED", "当前授权的设备数量已达到上限。", 409);
    }
    if (existing.public_key_jwk && existing.public_key_jwk !== "{}" && !constantTimeEqual(existing.public_key_jwk, payload.publicJwkText)) {
      throw new ApiError("DEVICE_KEY_MISMATCH", "当前设备身份密钥不匹配，请联系服务方解绑旧设备。", 403);
    }
    const statement = env.DB.prepare(`UPDATE device SET name = ?, platform = ?, arch = ?, app_version = ?, status = 'active',
        public_key_jwk = ?, last_seen_at = ?, deactivated_at = NULL, transfer_available_at = NULL WHERE id = ? AND ${operation.sql}`)
      .bind(payload.name, payload.platform, payload.arch, payload.appVersion, payload.publicJwkText, now, existing.id, ...operation.binds);
    return {
      device: {
        ...existing,
        name: payload.name,
        platform: payload.platform,
        arch: payload.arch,
        app_version: payload.appVersion,
        public_key_jwk: payload.publicJwkText,
        status: "active",
        last_seen_at: now,
        deactivated_at: null,
        transfer_available_at: null
      },
      statement,
      existing: true,
      sourceDevice: existing
    };
  }
  if (!sellerOverride) {
    const cooldown = await currentTransferCooldown(env, accountId, now);
    if (cooldown.availableAt && cooldown.availableAt > now) throw transferCooldownError(cooldown, now);
  }
  const activeCount = Number((await env.DB.prepare("SELECT COUNT(*) AS count FROM device WHERE account_id = ? AND status = 'active'").bind(accountId).first())?.count || 0);
  if (!sellerOverride && activeCount >= Number(license.max_devices || 1)) throw new ApiError("DEVICE_LIMIT_REACHED", "当前授权的设备数量已达到上限。", 409);
  const row = {
    id: crypto.randomUUID(), account_id: accountId, install_id: payload.installId, name: payload.name,
    platform: payload.platform, arch: payload.arch, app_version: payload.appVersion, public_key_jwk: payload.publicJwkText,
    status: "active", activated_at: now, last_seen_at: now
  };
  const statement = env.DB.prepare(`INSERT INTO device
      (id, account_id, install_id, name, platform, arch, app_version, public_key_jwk, status, activated_at, last_seen_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ? WHERE ${operation.sql}`)
    .bind(row.id, accountId, payload.installId, payload.name, payload.platform, payload.arch, payload.appVersion, payload.publicJwkText, now, now, ...operation.binds);
  return { device: row, statement, existing: false, sourceDevice: null };
}

async function licenseTransactionError(env, accountId, error) {
  const message = String(error?.message || error);
  if (message.includes("DEVICE_LIMIT_REACHED")) return new ApiError("DEVICE_LIMIT_REACHED", "当前授权的设备数量已达到上限。", 409);
  if (message.includes("DEVICE_REVOKED")) return new ApiError("DEVICE_REVOKED", "当前设备已被撤销。", 403);
  if (/UNIQUE constraint failed: device_nonce\.nonce/i.test(message) || message.includes("DEVICE_PROOF_REPLAYED")) {
    return new ApiError("DEVICE_PROOF_REPLAYED", "设备身份凭证已经使用。", 409);
  }
  if (message.includes("CLOUD_QUOTA_PLAN_TOO_SMALL")) {
    const usage = await env.DB.prepare(`SELECT committed_bytes, reserved_bytes
      FROM account_backup_usage WHERE account_id = ?`).bind(accountId).first();
    const committedBytes = Number(usage?.committed_bytes || 0);
    const reservedBytes = Number(usage?.reserved_bytes || 0);
    return new ApiError("CLOUD_QUOTA_PLAN_TOO_SMALL", "新授权的云空间小于当前已占用空间。", 409, {
      committedBytes,
      reservedBytes,
      occupiedBytes: committedBytes + reservedBytes
    });
  }
  if (/LICENSE_KEY_ALREADY_REDEEMED|LICENSE_KEY_UNAVAILABLE|license_redemption|license_key/i.test(message)) {
    return new ApiError("LICENSE_KEY_UNAVAILABLE", "卡密无效、已使用或已停用。", 409);
  }
  return error;
}

async function signEntitlement(env, account, license, device) {
  const issuedAt = nowIso();
  const leaseEnd = addMs(issuedAt, Math.max(1, Number(env.OFFLINE_LEASE_DAYS || 30)) * 24 * 60 * 60 * 1000);
  const offlineUntil = license.perpetual
    ? leaseEnd
    : new Date(Math.min(utcTimestamp(leaseEnd), utcTimestamp(license.expires_at))).toISOString();
  const header = { alg: "EdDSA", typ: "JWT", kid: env.LICENSE_SIGNING_KEY_ID || "license-v1" };
  const payload = {
    iss: "business-manager-cloud",
    sub: account.account_id || account.id,
    username: account.username,
    deviceId: device.id,
    installId: device.install_id,
    status: license.status,
    perpetual: Boolean(license.perpetual),
    licenseExpiresAt: license.expires_at ? utcIso(license.expires_at) : null,
    offlineUntil,
    maxDevices: Number(license.max_devices || 1),
    cloudQuotaBytes: Number(license.cloud_quota_bytes || 0),
    features: safeJsonArray(license.features_json),
    updateChannel: license.update_channel || "stable",
    licenseVersion: Number(license.version || 1),
    serverTime: issuedAt,
    iat: Math.floor(new Date(issuedAt).getTime() / 1000),
    exp: Math.floor(new Date(offlineUntil).getTime() / 1000)
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const privateJwk = JSON.parse(decoder.decode(base64UrlDecode(env.LICENSE_SIGNING_PRIVATE_JWK_B64)));
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", key, encoder.encode(`${encodedHeader}.${encodedPayload}`)));
  return { token: `${encodedHeader}.${encodedPayload}.${base64UrlEncode(signature)}`, payload };
}

async function validateEntitlement(env, body, session) {
  const license = await activeLicense(env, session.account_id);
  const install = await verifyInstallPayload(body);
  const operation = createLicenseOperation(install);
  const activation = await prepareDeviceActivation(env, session.account_id, license, install, operation);
  const updatedAt = nowIso();
  let results;
  try {
    results = await env.DB.batch([
      nonceInsertStatement(env, install, session, license, activation.sourceDevice, operation),
      activation.statement,
      env.DB.prepare(`UPDATE account SET status = 'active', updated_at = ? WHERE id = ? AND status = 'pending' AND ${operation.sql}`)
        .bind(updatedAt, session.account_id, ...operation.binds)
    ]);
  } catch (error) {
    throw await licenseTransactionError(env, session.account_id, error);
  }
  if (Number(results[0].meta?.changes) !== 1 || Number(results[1].meta?.changes) !== 1)
    throw new ApiError('LICENSE_STATE_CHANGED', '账号、设备或授权已变化，请重新验证。', 409);
  const entitlement = await signEntitlement(env, session, license, activation.device);
  await assertEntitlementReplyCurrent(env, session, license, activation.device);
  return json({ ok: true, license: entitlement.payload, entitlement: entitlement.token, device: activation.device });
}

async function redeem(request, env) {
  const session = await accountSession(request, env);
  const body = await parseJson(request, 32 * 1024);
  const normalized = normalizeLicenseKey(body.licenseKey);
  if (!normalized) throw new ApiError("LICENSE_KEY_INVALID", "请输入有效卡密。", 400);
  await rateLimit(env, `redeem:${session.account_id}:${requestIp(request)}`, 10, 15 * 60);
  const keyHash = await hmacSha256(env.LICENSE_KEY_PEPPER, normalized);
  const keyRow = await env.DB.prepare("SELECT * FROM license_key WHERE key_hash = ?").bind(keyHash).first();
  if (keyRow?.status === "redeemed" && keyRow.redeemed_by_account_id === session.account_id) {
    return validateEntitlement(env, body, session);
  }
  if (!keyRow || keyRow.status !== "active" || keyRow.redeemed_at) throw new ApiError("LICENSE_KEY_UNAVAILABLE", "卡密无效、已使用或已停用。", 409);
  if (keyRow.fixed_expires_at && new Date(keyRow.fixed_expires_at).getTime() <= Date.now()) {
    throw new ApiError("LICENSE_KEY_EXPIRED", "该卡密的固定到期时间已过，无法兑换。", 409);
  }
  const install = await verifyInstallPayload(body);
  const [deviceRow, activeCountRow, usage] = await Promise.all([
    env.DB.prepare("SELECT * FROM device WHERE account_id = ? AND install_id = ?").bind(session.account_id, install.installId).first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM device WHERE account_id = ? AND status = 'active'").bind(session.account_id).first(),
    env.DB.prepare("SELECT committed_bytes, reserved_bytes FROM account_backup_usage WHERE account_id = ?").bind(session.account_id).first()
  ]);
  const activeDevices = Number(activeCountRow?.count || 0);
  const maxDevices = Number(keyRow.max_devices || 1);
  const activatesNewSlot = !deviceRow || deviceRow.status !== "active";
  if (activeDevices > maxDevices || (activatesNewSlot && activeDevices >= maxDevices)) {
    throw new ApiError("LICENSE_DEVICE_PLAN_TOO_SMALL", "新卡密的设备额度不足以激活当前设备，请先解绑设备或使用更高额度的卡密。", 409, {
      activeDevices,
      maxDevices,
      activatesNewSlot
    });
  }
  const committedBytes = Number(usage?.committed_bytes || 0);
  const reservedBytes = Number(usage?.reserved_bytes || 0);
  if (committedBytes + reservedBytes > Number(keyRow.cloud_quota_bytes || 0)) {
    throw new ApiError("CLOUD_QUOTA_PLAN_TOO_SMALL", "新卡密的云空间小于当前已占用空间。", 409, {
      committedBytes,
      reservedBytes,
      occupiedBytes: committedBytes + reservedBytes,
      quotaBytes: Number(keyRow.cloud_quota_bytes || 0)
    });
  }
  const sourceLicense = await env.DB.prepare("SELECT * FROM account_license WHERE account_id = ?").bind(session.account_id).first();
  const operation = createLicenseOperation(install);
  const activation = await prepareDeviceActivation(env, session.account_id, keyRow, install, operation);
  const redeemedAt = nowIso();
  const permanent = keyRow.duration_unit === "permanent" ? 1 : 0;
  const fixedExpiresAt = keyRow.fixed_expires_at || null;
  const durationMode = fixedExpiresAt ? "fixed" : keyRow.duration_unit;
  const upsert = env.DB.prepare(`INSERT INTO account_license
      (account_id, status, perpetual, expires_at, max_devices, cloud_quota_bytes, features_json, update_channel,
       last_duration_unit, last_duration_value, version, updated_at)
    SELECT ?, 'active', ?,
      CASE
        WHEN ? = 1 THEN NULL
        WHEN ? IS NOT NULL THEN ?
        ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || ? || ' ' || ? || CASE WHEN ? = 1 THEN '' ELSE 's' END)
      END,
      ?, ?, ?, ?, ?, ?, 1, ? WHERE ${operation.sql}
    ON CONFLICT(account_id) DO UPDATE SET
      status = 'active',
      perpetual = CASE WHEN account_license.perpetual = 1 OR excluded.perpetual = 1 THEN 1 ELSE 0 END,
      expires_at = CASE
        WHEN account_license.perpetual = 1 OR excluded.perpetual = 1 THEN NULL
        WHEN ? IS NOT NULL THEN CASE
          WHEN account_license.expires_at IS NOT NULL AND julianday(account_license.expires_at) > julianday(?)
            THEN strftime('%Y-%m-%dT%H:%M:%fZ', account_license.expires_at) ELSE ? END
        ELSE strftime('%Y-%m-%dT%H:%M:%fZ',
          CASE WHEN account_license.expires_at IS NOT NULL AND julianday(account_license.expires_at) > julianday(excluded.updated_at)
            THEN account_license.expires_at ELSE excluded.updated_at END,
          '+' || excluded.last_duration_value || ' ' || excluded.last_duration_unit || CASE WHEN excluded.last_duration_value = 1 THEN '' ELSE 's' END)
        END,
      max_devices = excluded.max_devices,
      cloud_quota_bytes = excluded.cloud_quota_bytes,
      features_json = excluded.features_json,
      update_channel = excluded.update_channel,
      last_duration_unit = excluded.last_duration_unit,
      last_duration_value = excluded.last_duration_value,
      version = account_license.version + 1,
      updated_at = excluded.updated_at`)
    .bind(
      session.account_id, permanent, permanent, fixedExpiresAt, fixedExpiresAt, redeemedAt,
      Number(keyRow.duration_value), keyRow.duration_unit, Number(keyRow.duration_value),
      Number(keyRow.max_devices), Number(keyRow.cloud_quota_bytes), keyRow.features_json, keyRow.update_channel,
      durationMode, Number(keyRow.duration_value), redeemedAt, ...operation.binds,
      fixedExpiresAt, fixedExpiresAt, fixedExpiresAt
    );
  let results;
  try {
    results = await env.DB.batch([
      nonceInsertStatement(env, install, session, sourceLicense, activation.sourceDevice, operation, keyRow),
      env.DB.prepare(`UPDATE license_key SET status = 'redeemed', redeemed_at = ?, redeemed_by_account_id = ?
        WHERE id = ? AND status = 'active' AND redeemed_at IS NULL AND ${operation.sql}`)
        .bind(redeemedAt, session.account_id, keyRow.id, ...operation.binds),
      env.DB.prepare(`INSERT INTO license_redemption (key_id, account_id, redeemed_at) SELECT ?, ?, ? WHERE ${operation.sql}`)
        .bind(keyRow.id, session.account_id, redeemedAt, ...operation.binds),
      upsert,
      activation.statement,
      env.DB.prepare(`UPDATE account SET status = 'active', updated_at = ? WHERE id = ? AND status = 'pending' AND ${operation.sql}`)
        .bind(redeemedAt, session.account_id, ...operation.binds)
    ]);
  } catch (error) {
    throw await licenseTransactionError(env, session.account_id, error);
  }
  if ([0, 1, 2, 3, 4].some(index => Number(results[index].meta?.changes) !== 1))
    throw new ApiError('LICENSE_STATE_CHANGED', '账号、设备或授权已变化，请重新验证。', 409);
  const license = await activeLicense(env, session.account_id);
  const entitlement = await signEntitlement(env, session, license, activation.device);
  await assertEntitlementReplyCurrent(env, session, license, activation.device);
  return json({ ok: true, license: entitlement.payload, entitlement: entitlement.token, device: activation.device });
}

async function validate(request, env) {
  const session = await accountSession(request, env);
  const body = await parseJson(request, 32 * 1024);
  return validateEntitlement(env, body, session);
}

async function status(request, env) {
  const session = await accountSession(request, env);
  const storedLicense = await env.DB.prepare("SELECT * FROM account_license WHERE account_id = ?").bind(session.account_id).first();
  const license = storedLicense ? { ...storedLicense, status: storedLicense.status === "active" && licenseExpired(storedLicense) ? "expired" : storedLicense.status } : null;
  const devices = await env.DB.prepare("SELECT * FROM device WHERE account_id = ? ORDER BY activated_at DESC").bind(session.account_id).all();
  return json({ ok: true, account: { id: session.account_id, username: session.username, status: session.account_status }, license, devices: devices.results || [] });
}

async function deactivateDevice(request, env, deviceId) {
  const session = await accountSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const recoveryCode = normalizeRecoveryCode(body.recoveryCode);
  const account = await env.DB.prepare("SELECT recovery_hash FROM account WHERE id = ?").bind(session.account_id).first();
  const supplied = await hmacSha256(env.RECOVERY_PEPPER, recoveryCode);
  if (!account || !constantTimeEqual(supplied, account.recovery_hash)) throw new ApiError("RECOVERY_FAILED", "云账号恢复码无效。", 401);
  const device = await env.DB.prepare("SELECT * FROM device WHERE id = ? AND account_id = ?").bind(deviceId, session.account_id).first();
  if (!device) throw new ApiError("DEVICE_NOT_FOUND", "未找到设备。", 404);
  if (String(body.installId || "") && String(body.installId) === String(device.install_id)) {
    throw new ApiError("CURRENT_DEVICE_DEACTIVATION_FORBIDDEN", "当前正在使用的设备不能在本机解绑。", 409);
  }
  if (device.status !== "active") throw new ApiError("DEVICE_NOT_ACTIVE", "该设备已经解绑或不可用。", 409);
  const now = nowIso();
  const eventId = crypto.randomUUID();
  const windowStart = addMs(now, -TRANSFER_WINDOW_MS);
  const markDevice = env.DB.prepare(`UPDATE device SET status = 'deactivated', deactivated_at = ?,
      transfer_available_at = ? WHERE id = ? AND account_id = ? AND status = 'active'
      AND transfer_available_at IS NULL`).bind(now, eventId, deviceId, session.account_id);
  const eventStatement = env.DB.prepare(`WITH stats AS (
      SELECT COUNT(*) + 1 AS sequence_in_window
      FROM device_transfer_event WHERE account_id = ? AND occurred_at > ?
    ), mapped AS (
      SELECT sequence_in_window,
        CASE WHEN sequence_in_window <= 1 THEN 0
          WHEN sequence_in_window = 2 THEN 300
          WHEN sequence_in_window = 3 THEN 600
          WHEN sequence_in_window = 4 THEN 1200
          WHEN sequence_in_window = 5 THEN 1800
          ELSE 3600 END AS cooldown_seconds
      FROM stats
    )
    INSERT INTO device_transfer_event
      (id, account_id, device_id, occurred_at, sequence_in_window, cooldown_seconds, available_at, actor_type, created_at)
    SELECT ?, ?, ?, ?, sequence_in_window, cooldown_seconds,
      strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || cooldown_seconds || ' seconds'), 'customer', ?
    FROM mapped
    WHERE EXISTS (SELECT 1 FROM device WHERE id = ? AND account_id = ? AND status = 'deactivated'
      AND transfer_available_at = ? AND deactivated_at = ?)`)
    .bind(session.account_id, windowStart, eventId, session.account_id, deviceId, now, now, now, deviceId, session.account_id, eventId, now);
  await env.DB.batch([
    // Marking the active row with the request UUID makes the operation
    // idempotent under concurrent clicks; only the request that changes the
    // row can insert the corresponding event.
    markDevice,
    eventStatement,
    env.DB.prepare(`UPDATE device SET status = 'deactivated', deactivated_at = ?,
      transfer_available_at = (SELECT available_at FROM device_transfer_event WHERE id = ?)
      WHERE id = ? AND account_id = ? AND transfer_available_at = ?`)
      .bind(now, eventId, deviceId, session.account_id, eventId)
  ]);
  const event = await env.DB.prepare("SELECT sequence_in_window, cooldown_seconds, available_at FROM device_transfer_event WHERE id = ?").bind(eventId).first();
  if (!event) throw new ApiError("DEVICE_NOT_ACTIVE", "设备状态已变化，请刷新后重试。", 409);
  return json({ ok: true, deviceId, transferAvailableAt: event.available_at,
    sequenceInWindow: Number(event.sequence_in_window), cooldownSeconds: Number(event.cooldown_seconds), serverTime: now });
}

async function sellerCreateKey(request, env) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 32 * 1024);
  const reason = String(body.reason || "").trim().slice(0, 500);
  if (reason.length < 3) throw new ApiError("SELLER_REASON_REQUIRED", "请输入至少 3 个字符的操作原因。", 400);
  const duration = sellerDurationValues(body);
  const unit = duration.durationUnit;
  const value = duration.durationValue;
  const maxDevices = Math.max(1, Math.min(100, Number(body.maxDevices || 1)));
  const quota = Math.max(10 * 1024 * 1024, Math.min(100 * 1024 * 1024 * 1024, Number(body.cloudQuotaBytes || env.DEFAULT_CLOUD_QUOTA_BYTES || 524288000)));
  const features = safeJsonArray(body.features);
  const channel = body.updateChannel === "internal" ? "internal" : "stable";
  const licenseKey = formatLicenseKey();
  const keyHash = await hmacSha256(env.LICENSE_KEY_PEPPER, normalizeLicenseKey(licenseKey));
  const id = crypto.randomUUID();
  const createdAt = nowIso();
  const hint = `BM-...-${licenseKey.slice(-5)}`;
  await env.DB.batch([env.DB.prepare(`INSERT INTO license_key
    (id, key_hash, label, duration_unit, duration_value, fixed_expires_at, max_devices, cloud_quota_bytes, features_json,
     update_channel, status, created_at, created_by, key_hint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`)
    .bind(id, keyHash, String(body.label || "").trim().slice(0, 120), unit, value, duration.fixedExpiresAt, maxDevices, quota, JSON.stringify(features), channel, createdAt, seller.email, hint),
    sellerAuditStatement(env, request, seller, "license-key-created", { reason, targetType: "license-key", targetId: id, detail: { id, durationMode: duration.durationMode, unit, value, fixedExpiresAt: duration.fixedExpiresAt, maxDevices, quota, channel } })]);
  return json({ ok: true, id, licenseKey, keyHint: hint, durationMode: duration.durationMode, durationUnit: unit, durationValue: value, fixedExpiresAt: duration.fixedExpiresAt, maxDevices, cloudQuotaBytes: quota, features, updateChannel: channel, createdAt }, 201);
}

async function sellerListAccounts(request, env) {
  const seller = await sellerSession(request, env);
  const rows = await env.DB.prepare(`SELECT a.id, a.username, a.status, a.created_at,
      ${effectiveLicenseStatusSql()} AS license_status, l.perpetual, l.expires_at, l.max_devices, l.cloud_quota_bytes, l.update_channel,
      (SELECT COUNT(*) FROM device d WHERE d.account_id = a.id AND d.status = 'active') AS active_devices,
      (SELECT COALESCE(SUM(b.stored_bytes), 0) FROM cloud_backup b
        WHERE b.account_id = a.id AND b.deleted_at IS NULL AND b.cleanup_requested_at IS NULL) AS backup_bytes
    FROM account a LEFT JOIN account_license l ON l.account_id = a.id ORDER BY a.created_at DESC LIMIT 1000`).all();
  await sellerAudit(env, request, seller, "accounts-viewed", { reason: "seller-console", detail: { count: rows.results?.length || 0 } });
  return json({ ok: true, accounts: rows.results || [] });
}

async function sellerRevoke(request, env, accountId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = String(body.reason || "").trim();
  if (reason.length < 3) throw new ApiError("SELLER_REASON_REQUIRED", "请输入撤销原因。", 400);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE account_license SET status = 'revoked', version = version + 1, updated_at = ? WHERE account_id = ?").bind(now, accountId),
    env.DB.prepare("UPDATE device SET status = 'revoked', deactivated_at = ? WHERE account_id = ? AND status = 'active'").bind(now, accountId),
    env.DB.prepare("UPDATE cloud_session SET revoked_at = ?, updated_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(now, now, accountId),
    sellerAuditStatement(env, request, seller, "license-revoked", { accountId, reason, targetType: "account-license", targetId: accountId })
  ]);
  return json({ ok: true, accountId, revokedAt: now });
}

async function sellerDeactivate(request, env, deviceId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = String(body.reason || "").trim();
  if (reason.length < 3) throw new ApiError("SELLER_REASON_REQUIRED", "请输入解绑原因。", 400);
  const device = await env.DB.prepare("SELECT * FROM device WHERE id = ?").bind(deviceId).first();
  if (!device) throw new ApiError("DEVICE_NOT_FOUND", "未找到设备。", 404);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE device SET status = 'deactivated', deactivated_at = ?, transfer_available_at = NULL WHERE id = ? AND status = 'active'")
      .bind(now, deviceId),
    sellerAuditStatement(env, request, seller, "device-deactivated", { accountId: device.account_id, reason, targetType: "device", targetId: deviceId, detail: { deviceId } })
  ]);
  return json({ ok: true, deviceId, deactivatedAt: now });
}

export async function handleLicenses(request, env, pathname) {
  if (request.method === "POST" && pathname === "/v1/licenses/redeem") return redeem(request, env);
  if (request.method === "POST" && pathname === "/v1/licenses/validate") return validate(request, env);
  if (request.method === "GET" && pathname === "/v1/licenses/status") return status(request, env);
  const deactivate = routeMatch(pathname, "/v1/devices/:deviceId/deactivate");
  if (request.method === "POST" && deactivate) return deactivateDevice(request, env, deactivate.deviceId);
  if (request.method === "POST" && pathname === "/v1/seller/license-keys") return sellerCreateKey(request, env);
  if (request.method === "GET" && pathname === "/v1/seller/accounts") return sellerListAccounts(request, env);
  const revoke = routeMatch(pathname, "/v1/seller/accounts/:accountId/revoke");
  if (request.method === "POST" && revoke) return sellerRevoke(request, env, revoke.accountId);
  const sellerDevice = routeMatch(pathname, "/v1/seller/devices/:deviceId/deactivate");
  if (request.method === "POST" && sellerDevice) return sellerDeactivate(request, env, sellerDevice.deviceId);
  return null;
}

export { activeLicense, signEntitlement };
