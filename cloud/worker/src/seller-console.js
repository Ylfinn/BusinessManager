import {
  ApiError,
  addMs,
  formatRecoveryCode,
  formatLicenseKey,
  hmacSha256,
  json,
  normalizeLicenseKey,
  nowIso,
  parseJson,
  randomToken,
  requestIp,
  routeMatch,
  sellerAuditStatement,
  sellerMutationSession,
  sellerSession
} from "./core.js";
import { derivePbkdf2Verifier, formatTemporaryPassword } from "./auth.js";
import { effectiveLicenseStatusSql } from "./licenses.js";
import { cloudSearchTerm } from './text-search.js';

const FEATURE_SET = new Set(["desktop", "mobile", "backup", "updates", "remoteDashboard"]);
const UNIT_SET = new Set(["day", "month", "year", "permanent", "fixed"]);
const CHANNEL_SET = new Set(["stable", "internal"]);

function pageValues(url) {
  const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(10, Math.min(100, Number.parseInt(url.searchParams.get("pageSize") || "20", 10) || 20));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function cleanReason(value) {
  const reason = String(value || "").trim().slice(0, 500);
  if (reason.length < 3) throw new ApiError("SELLER_REASON_REQUIRED", "请输入至少 3 个字符的操作原因。", 400);
  return reason;
}

function features(value) {
  const rows = Array.isArray(value) ? [...new Set(value.map((item) => String(item).trim()).filter(Boolean))] : [];
  if (rows.some((item) => !FEATURE_SET.has(item))) throw new ApiError("LICENSE_FEATURES_INVALID", "授权功能集无效。", 400);
  return rows;
}

function parseStoredArray(value) {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    return [];
  }
}

function effectiveKeyStatus(row, now = Date.now()) {
  if (row?.status === "active" && row?.fixed_expires_at
    && new Date(row.fixed_expires_at).getTime() <= now) return "expired";
  return row?.status || "unknown";
}

function licenseValues(body, fallback = null, options = {}) {
  const fallbackUnit = fallback?.fixed_expires_at ? "fixed" : fallback?.duration_unit;
  const unit = String(body.durationUnit ?? fallbackUnit ?? "month");
  if (!UNIT_SET.has(unit)) throw new ApiError("LICENSE_DURATION_INVALID", "卡密期限类型无效。", 400);
  const value = unit === "permanent" || unit === "fixed" ? 1 : Number(body.durationValue ?? fallback?.duration_value ?? 1);
  let fixedExpiresAt = null;
  if (unit === "fixed") {
    const source = String(body.fixedExpiresAt ?? fallback?.fixed_expires_at ?? "").trim();
    const parsed = new Date(source);
    const fallbackTime = fallback?.fixed_expires_at ? new Date(fallback.fixed_expires_at).getTime() : Number.NaN;
    const unchangedExpiredFallback = Boolean(options.allowExpiredFixed && Number.isFinite(fallbackTime)
      && !Number.isNaN(parsed.getTime()) && Math.abs(parsed.getTime() - fallbackTime) < 1000);
    if (!source || Number.isNaN(parsed.getTime()) || (parsed.getTime() <= Date.now() && !unchangedExpiredFallback)) {
      throw new ApiError("LICENSE_FIXED_EXPIRY_INVALID", "固定到期时间必须晚于当前时间。", 400);
    }
    fixedExpiresAt = parsed.toISOString();
  }
  const maxDevices = Number(body.maxDevices ?? fallback?.max_devices ?? 1);
  const quota = Number(body.cloudQuotaBytes ?? fallback?.cloud_quota_bytes ?? 524288000);
  const updateChannel = String(body.updateChannel ?? fallback?.update_channel ?? "stable");
  const featureRows = body.features === undefined ? parseStoredArray(fallback?.features_json) : features(body.features);
  if (!Number.isInteger(value) || value < 1 || value > 120) throw new ApiError("LICENSE_DURATION_INVALID", "期限数量必须为 1 到 120。", 400);
  if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 100) throw new ApiError("LICENSE_DEVICE_LIMIT_INVALID", "设备数必须为 1 到 100。", 400);
  if (!Number.isSafeInteger(quota) || quota < 10 * 1024 * 1024 || quota > 100 * 1024 * 1024 * 1024) {
    throw new ApiError("LICENSE_QUOTA_INVALID", "云空间必须在 10 MB 到 100 GB 之间。", 400);
  }
  if (!CHANNEL_SET.has(updateChannel)) throw new ApiError("LICENSE_CHANNEL_INVALID", "更新渠道无效。", 400);
  return {
    durationUnit: unit === "fixed" ? "day" : unit,
    durationMode: unit,
    durationValue: value,
    fixedExpiresAt,
    maxDevices,
    cloudQuotaBytes: quota,
    features: featureRows,
    updateChannel
  };
}

function auditSql(env, request, seller, action, values, conditionSql, conditionBinds) {
  return env.DB.prepare(`INSERT INTO seller_audit
    (id, seller_email, action, account_id, backup_id, reason, ip, detail_json, created_at, target_type, target_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${conditionSql}`)
    .bind(
      crypto.randomUUID(), seller.email, action, values.accountId || null, values.backupId || null,
      values.reason, requestIp(request), JSON.stringify(values.detail || {}), nowIso(),
      values.targetType || null, values.targetId || null, ...conditionBinds
    );
}

async function dashboard(request, env) {
  const seller = await sellerSession(request, env);
  const [keys, licenses, accounts, devices, backups, trends, versions, alerts] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS total,
      SUM(status = 'active' AND (fixed_expires_at IS NULL OR julianday(fixed_expires_at) > julianday(?))) AS active,
      SUM(status = 'active' AND fixed_expires_at IS NOT NULL AND julianday(fixed_expires_at) <= julianday(?)) AS expired,
      SUM(status = 'redeemed') AS redeemed, SUM(status = 'disabled') AS disabled
      FROM license_key`).bind(nowIso(), nowIso()),
    env.DB.prepare(`SELECT COUNT(*) AS total, SUM(${effectiveLicenseStatusSql("account_license")} = 'active') AS active, SUM(status = 'revoked') AS revoked,
      SUM(${effectiveLicenseStatusSql("account_license")} = 'expired') AS expired,
      SUM(status = 'active' AND perpetual = 0 AND julianday(expires_at) > julianday(?) AND julianday(expires_at) <= julianday(?, '+7 days')) AS expiring7,
      SUM(status = 'active' AND perpetual = 0 AND julianday(expires_at) > julianday(?) AND julianday(expires_at) <= julianday(?, '+30 days')) AS expiring30
      FROM account_license`).bind(nowIso(), nowIso(), nowIso(), nowIso()),
    env.DB.prepare(`SELECT COUNT(*) AS total, SUM(status = 'active') AS active, SUM(status = 'suspended') AS suspended,
      SUM(status = 'pending') AS pending FROM account`),
    env.DB.prepare(`SELECT COUNT(*) AS total, SUM(status = 'active') AS active, SUM(status = 'deactivated') AS deactivated,
      SUM(status = 'revoked') AS revoked FROM device`),
    env.DB.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(stored_bytes), 0) AS stored_bytes,
      SUM(health_status = 'invalid') AS unhealthy FROM cloud_backup
      WHERE deleted_at IS NULL AND cleanup_requested_at IS NULL`),
    env.DB.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS created,
      SUM(status = 'redeemed') AS redeemed FROM license_key WHERE created_at >= datetime(?, '-29 days')
      GROUP BY substr(created_at, 1, 10) ORDER BY day`).bind(nowIso()),
    env.DB.prepare(`SELECT app_version, COUNT(*) AS devices FROM device WHERE status = 'active'
      GROUP BY app_version ORDER BY devices DESC, app_version DESC LIMIT 8`),
    env.DB.prepare(`SELECT a.id, a.username, l.expires_at FROM account_license l JOIN account a ON a.id = l.account_id
      WHERE l.status = 'active' AND l.perpetual = 0 AND julianday(l.expires_at) > julianday(?) AND julianday(l.expires_at) <= julianday(?, '+30 days')
      ORDER BY julianday(l.expires_at) LIMIT 8`).bind(nowIso(), nowIso())
  ]);
  return json({
    ok: true,
    seller: { email: seller.email },
    keys: keys.results?.[0] || {}, licenses: licenses.results?.[0] || {}, accounts: accounts.results?.[0] || {},
    devices: devices.results?.[0] || {}, backups: backups.results?.[0] || {},
    trends: trends.results || [], versions: versions.results || [], alerts: alerts.results || []
  });
}

async function listPlans(request, env) {
  await sellerSession(request, env);
  const url = new URL(request.url);
  const { page, pageSize, offset } = pageValues(url);
  const status = String(url.searchParams.get("status") || "");
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
  const match = cloudSearchTerm(search);
  const where = `WHERE (? = '' OR status = ?) AND (? = '' OR ${match.sql('name')} OR ${match.sql('description')})`;
  const binds = [status, status, search, match.value, match.value];
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM license_plan ${where}`).bind(...binds).first();
  const rows = await env.DB.prepare(`SELECT * FROM license_plan ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, pageSize, offset).all();
  return json({ ok: true, plans: (rows.results || []).map((row) => ({
    ...row, duration_mode: row.fixed_expires_at ? "fixed" : row.duration_unit,
    features: parseStoredArray(row.features_json)
  })), total: Number(count?.count || 0), page, pageSize });
}

async function createPlan(request, env) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 32 * 1024);
  const reason = cleanReason(body.reason);
  const name = String(body.name || "").trim().slice(0, 60);
  if (name.length < 2) throw new ApiError("LICENSE_PLAN_NAME_INVALID", "授权方案名称至少需要 2 个字符。", 400);
  const duplicate = await env.DB.prepare("SELECT id FROM license_plan WHERE name = ?").bind(name).first();
  if (duplicate) throw new ApiError("LICENSE_PLAN_NAME_EXISTS", "授权方案名称已存在。", 409, { planId: duplicate.id });
  const values = licenseValues(body);
  const id = crypto.randomUUID();
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO license_plan
      (id, name, description, duration_unit, duration_value, fixed_expires_at, max_devices, cloud_quota_bytes, features_json,
       update_channel, status, version, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'enabled', 1, ?, ?, ?)`)
      .bind(id, name, String(body.description || "").trim().slice(0, 240), values.durationUnit, values.durationValue,
        values.fixedExpiresAt, values.maxDevices, values.cloudQuotaBytes, JSON.stringify(values.features), values.updateChannel,
        seller.email, now, now),
    sellerAuditStatement(env, request, seller, "license-plan-created", {
      reason, targetType: "license-plan", targetId: id, detail: { after: { name, ...values } }
    })
  ]);
  return json({ ok: true, id, version: 1 }, 201);
}

async function updatePlan(request, env, id) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 32 * 1024);
  const reason = cleanReason(body.reason);
  const current = await env.DB.prepare("SELECT * FROM license_plan WHERE id = ?").bind(id).first();
  if (!current) throw new ApiError("LICENSE_PLAN_NOT_FOUND", "未找到授权方案。", 404);
  const expectedVersion = Number(body.expectedVersion);
  if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(current.version)) throw new ApiError("REVISION_CONFLICT", "授权方案已被其他操作修改，请刷新后重试。", 409);
  const values = licenseValues(body, current, { allowExpiredFixed: true });
  const name = String(body.name ?? current.name).trim().slice(0, 60);
  const description = String(body.description ?? current.description).trim().slice(0, 240);
  const status = body.status === undefined ? current.status : String(body.status);
  if (name.length < 2 || !new Set(["enabled", "disabled"]).has(status)) throw new ApiError("LICENSE_PLAN_INVALID", "授权方案内容无效。", 400);
  const duplicate = await env.DB.prepare("SELECT id FROM license_plan WHERE name = ? AND id <> ?").bind(name, id).first();
  if (duplicate) throw new ApiError("LICENSE_PLAN_NAME_EXISTS", "授权方案名称已存在。", 409, { planId: duplicate.id });
  const now = nowIso();
  const after = { name, description, status, ...values, version: expectedVersion + 1 };
  const operationId = crypto.randomUUID();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE license_plan SET name = ?, description = ?, duration_unit = ?, duration_value = ?, fixed_expires_at = ?,
      max_devices = ?, cloud_quota_bytes = ?, features_json = ?, update_channel = ?, status = ?, version = version + 1, updated_at = ?, last_operation_id = ?
      WHERE id = ? AND version = ?`)
      .bind(name, description, values.durationUnit, values.durationValue, values.fixedExpiresAt, values.maxDevices, values.cloudQuotaBytes,
        JSON.stringify(values.features), values.updateChannel, status, now, operationId, id, expectedVersion),
    auditSql(env, request, seller, "license-plan-updated", {
      reason, targetType: "license-plan", targetId: id, detail: { operationId, before: current, after }
    }, "EXISTS (SELECT 1 FROM license_plan WHERE id = ? AND last_operation_id = ?)", [id, operationId])
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError("REVISION_CONFLICT", "授权方案已被其他操作修改，请刷新后重试。", 409);
  return json({ ok: true, id, version: expectedVersion + 1 });
}

async function createBatch(request, env) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 64 * 1024);
  const reason = cleanReason(body.reason);
  const clientRequestId = String(body.clientRequestId || "").trim();
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(clientRequestId)) throw new ApiError("CLIENT_REQUEST_ID_INVALID", "批次请求标识无效。", 400);
  const existing = await env.DB.prepare("SELECT id, name, quantity, created_at FROM license_batch WHERE client_request_id = ?").bind(clientRequestId).first();
  if (existing) throw new ApiError("LICENSE_BATCH_ALREADY_CREATED", "该批次已经生成，卡密明文无法再次返回。", 409, { batch: existing });
  const count = Number(body.count || 1);
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new ApiError("LICENSE_BATCH_SIZE_INVALID", "单批生成数量必须为 1 到 100。", 400);
  let plan = null;
  if (body.planId) {
    plan = await env.DB.prepare("SELECT * FROM license_plan WHERE id = ? AND status = 'enabled'").bind(String(body.planId)).first();
    if (!plan) throw new ApiError("LICENSE_PLAN_NOT_FOUND", "未找到可用的授权方案。", 404);
  }
  const values = licenseValues(plan ? {} : body, plan);
  const name = String(body.name || body.label || `卡密批次 ${new Date().toISOString().slice(0, 10)}`).trim().slice(0, 80);
  const label = String(body.label || name).trim().slice(0, 120);
  const batchId = crypto.randomUUID();
  const createdAt = nowIso();
  const snapshot = { ...values, planName: plan?.name || null };
  const plaintext = [];
  const statements = [env.DB.prepare(`INSERT INTO license_batch
    (id, client_request_id, name, label, plan_id, quantity, snapshot_json, created_by, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(batchId, clientRequestId, name, label, plan?.id || null, count, JSON.stringify(snapshot), seller.email, reason, createdAt)];
  for (let index = 0; index < count; index += 1) {
    const licenseKey = formatLicenseKey();
    const normalized = normalizeLicenseKey(licenseKey);
    const id = crypto.randomUUID();
    const hint = `BM-...-${licenseKey.slice(-5)}`;
    plaintext.push({ id, licenseKey, hint });
    statements.push(env.DB.prepare(`INSERT INTO license_key
      (id, key_hash, label, duration_unit, duration_value, fixed_expires_at, max_devices, cloud_quota_bytes, features_json,
       update_channel, status, created_at, created_by, batch_id, key_hint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`)
      .bind(id, await hmacSha256(env.LICENSE_KEY_PEPPER, normalized), label, values.durationUnit, values.durationValue,
        values.fixedExpiresAt, values.maxDevices, values.cloudQuotaBytes, JSON.stringify(values.features), values.updateChannel,
        createdAt, seller.email, batchId, hint));
  }
  statements.push(sellerAuditStatement(env, request, seller, "license-batch-created", {
    reason, targetType: "license-batch", targetId: batchId, detail: { name, count, snapshot, planId: plan?.id || null }
  }));
  await env.DB.batch(statements);
  return json({ ok: true, batch: { id: batchId, name, quantity: count, createdAt, snapshot }, licenseKeys: plaintext }, 201);
}

async function listBatches(request, env) {
  await sellerSession(request, env);
  const url = new URL(request.url);
  const { page, pageSize, offset } = pageValues(url);
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
  const match = cloudSearchTerm(search);
  const where = `WHERE (? = '' OR ${match.sql('b.name')} OR ${match.sql('b.label')} OR ${match.sql('p.name')})`;
  const binds = [search, match.value, match.value, match.value];
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM license_batch b LEFT JOIN license_plan p ON p.id = b.plan_id ${where}`).bind(...binds).first();
  const now = nowIso();
  const rows = await env.DB.prepare(`SELECT b.*, p.name AS plan_name,
      SUM(k.status = 'active' AND (k.fixed_expires_at IS NULL OR julianday(k.fixed_expires_at) > julianday(?))) AS active_count,
      SUM(k.status = 'active' AND k.fixed_expires_at IS NOT NULL AND julianday(k.fixed_expires_at) <= julianday(?)) AS expired_count,
      SUM(k.status = 'redeemed') AS redeemed_count, SUM(k.status = 'disabled') AS disabled_count
    FROM license_batch b LEFT JOIN license_plan p ON p.id = b.plan_id LEFT JOIN license_key k ON k.batch_id = b.id
    ${where} GROUP BY b.id ORDER BY b.created_at DESC LIMIT ? OFFSET ?`).bind(now, now, ...binds, pageSize, offset).all();
  return json({ ok: true, batches: (rows.results || []).map((row) => ({ ...row, snapshot: JSON.parse(row.snapshot_json) })), total: Number(count?.count || 0), page, pageSize });
}

async function listKeys(request, env) {
  await sellerSession(request, env);
  const url = new URL(request.url);
  const { page, pageSize, offset } = pageValues(url);
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
  const status = String(url.searchParams.get("status") || "");
  const channel = String(url.searchParams.get("channel") || "");
  const batchId = String(url.searchParams.get("batchId") || "");
  const now = nowIso();
  const match = cloudSearchTerm(search);
  const where = `WHERE (? = '' OR ${match.sql('k.key_hint')} OR ${match.sql('k.label')} OR ${match.sql('b.name')} OR ${match.sql('a.username')})
    AND (? = ''
      OR (? = 'expired' AND k.status = 'active' AND k.fixed_expires_at IS NOT NULL AND julianday(k.fixed_expires_at) <= julianday(?))
      OR (? = 'active' AND k.status = 'active' AND (k.fixed_expires_at IS NULL OR julianday(k.fixed_expires_at) > julianday(?)))
      OR (? NOT IN ('active', 'expired') AND k.status = ?))
    AND (? = '' OR k.update_channel = ?) AND (? = '' OR k.batch_id = ?)`;
  const binds = [search, match.value, match.value, match.value, match.value,
    status, status, now, status, now, status, status, channel, channel, batchId, batchId];
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM license_key k LEFT JOIN license_batch b ON b.id = k.batch_id
    LEFT JOIN account a ON a.id = k.redeemed_by_account_id ${where}`).bind(...binds).first();
  const rows = await env.DB.prepare(`SELECT k.id, k.key_hint, k.label, k.duration_unit, k.duration_value, k.fixed_expires_at, k.max_devices,
      k.cloud_quota_bytes, k.features_json, k.update_channel, k.status, k.redeemed_at, k.created_at,
      k.disabled_at, k.disabled_by, k.disable_reason, k.batch_id, b.name AS batch_name,
      a.id AS redeemed_account_id, a.username AS redeemed_by, a.status AS redeemed_account_status,
      ${effectiveLicenseStatusSql()} AS redeemed_license_status, l.expires_at AS redeemed_license_expires_at
    FROM license_key k LEFT JOIN license_batch b ON b.id = k.batch_id LEFT JOIN account a ON a.id = k.redeemed_by_account_id
      LEFT JOIN account_license l ON l.account_id = a.id
    ${where} ORDER BY k.created_at DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ ok: true, keys: (rows.results || []).map((row) => ({
    ...row, effective_status: effectiveKeyStatus(row), features: parseStoredArray(row.features_json)
  })), total: Number(count?.count || 0), page, pageSize });
}

async function keyDetail(request, env, keyId) {
  await sellerSession(request, env);
  const key = await env.DB.prepare(`SELECT k.id, k.key_hint, k.label, k.duration_unit, k.duration_value, k.fixed_expires_at,
      k.max_devices, k.cloud_quota_bytes, k.features_json, k.update_channel, k.status, k.redeemed_at,
      k.created_at, k.created_by, k.disabled_at, k.disabled_by, k.disable_reason, k.batch_id,
      b.name AS batch_name, b.label AS batch_label, b.snapshot_json,
      a.id AS account_id, a.username, a.status AS account_status, a.created_at AS account_created_at,
      ${effectiveLicenseStatusSql()} AS license_status, l.perpetual, l.expires_at AS account_expires_at,
      l.max_devices AS account_max_devices, l.features_json AS account_features_json,
      l.update_channel AS account_update_channel
    FROM license_key k LEFT JOIN license_batch b ON b.id = k.batch_id
      LEFT JOIN account a ON a.id = k.redeemed_by_account_id
      LEFT JOIN account_license l ON l.account_id = a.id
    WHERE k.id = ?`).bind(keyId).first();
  if (!key) throw new ApiError("LICENSE_KEY_NOT_FOUND", "未找到卡密。", 404);
  const redemption = await env.DB.prepare(`SELECT redeemed_at FROM license_redemption WHERE key_id = ?`).bind(keyId).first();
  const account = key.account_id ? {
    id: key.account_id, username: key.username, status: key.account_status, created_at: key.account_created_at,
    license_status: key.license_status, perpetual: key.perpetual, expires_at: key.account_expires_at,
    max_devices: key.account_max_devices, features: parseStoredArray(key.account_features_json),
    update_channel: key.account_update_channel
  } : null;
  return json({ ok: true, key: {
    ...key, effective_status: effectiveKeyStatus(key), features: parseStoredArray(key.features_json),
    redemption: redemption || null, snapshot: key.snapshot_json ? JSON.parse(key.snapshot_json) : null
  }, account });
}

async function setKeyStatus(request, env, keyId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = cleanReason(body.reason);
  const desired = body.status === "active" ? "active" : body.status === "disabled" ? "disabled" : "";
  if (!desired) throw new ApiError("LICENSE_KEY_STATUS_INVALID", "卡密状态无效。", 400);
  const current = await env.DB.prepare("SELECT id, status, redeemed_at, last_status_operation_id FROM license_key WHERE id = ?").bind(keyId).first();
  if (!current) throw new ApiError("LICENSE_KEY_NOT_FOUND", "未找到卡密。", 404);
  if (current.redeemed_at || current.status === "redeemed") throw new ApiError("LICENSE_KEY_REDEEMED", "已兑换卡密不能修改状态。", 409);
  if (current.status === desired) return json({ ok: true, id: keyId, status: desired, changed: false });
  const now = nowIso();
  const operationId = crypto.randomUUID();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE license_key SET status = ?, disabled_at = ?, disabled_by = ?, disable_reason = ?, last_status_operation_id = ?
      WHERE id = ? AND status = ? AND redeemed_at IS NULL AND last_status_operation_id IS ?`)
      .bind(desired, desired === "disabled" ? now : null, desired === "disabled" ? seller.email : null, desired === "disabled" ? reason : null,
        operationId, keyId, current.status, current.last_status_operation_id ?? null),
    sellerAuditStatement(env, request, seller, desired === "disabled" ? "license-key-disabled" : "license-key-enabled", {
      reason, targetType: "license-key", targetId: keyId, detail: { before: current.status, after: desired, operationId },
      conditionSql: 'EXISTS (SELECT 1 FROM license_key WHERE id = ? AND last_status_operation_id = ?)',
      conditionBinds: [keyId, operationId]
    })
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError('REVISION_CONFLICT', '卡密状态已变化，请刷新后重试。', 409);
  return json({ ok: true, id: keyId, status: desired, changed: true });
}

async function disableBatch(request, env, batchId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = cleanReason(body.reason);
  const batch = await env.DB.prepare("SELECT id, name FROM license_batch WHERE id = ?").bind(batchId).first();
  if (!batch) throw new ApiError("LICENSE_BATCH_NOT_FOUND", "未找到卡密批次。", 404);
  const now = nowIso();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE license_key SET status = 'disabled', disabled_at = ?, disabled_by = ?, disable_reason = ?
      WHERE batch_id = ? AND status = 'active' AND redeemed_at IS NULL`).bind(now, seller.email, reason, batchId),
    sellerAuditStatement(env, request, seller, "license-batch-disabled", {
      reason, targetType: "license-batch", targetId: batchId, detail: { name: batch.name }
    })
  ]);
  return json({ ok: true, id: batchId, disabled: Number(results[0].meta?.changes || 0) });
}

async function listAccounts(request, env) {
  await sellerSession(request, env);
  const url = new URL(request.url);
  const { page, pageSize, offset } = pageValues(url);
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
  const accountStatus = String(url.searchParams.get("accountStatus") || "");
  const licenseStatus = String(url.searchParams.get("licenseStatus") || "");
  const channel = String(url.searchParams.get("channel") || "");
  const match = cloudSearchTerm(search);
  const where = `WHERE (? = '' OR ${match.sql('a.username')} OR EXISTS (SELECT 1 FROM license_key sk WHERE sk.redeemed_by_account_id = a.id AND ${match.sql('sk.key_hint')}))
    AND (? = '' OR a.status = ?)
    AND (? = '' OR ${effectiveLicenseStatusSql()} = ?) AND (? = '' OR l.update_channel = ?)`;
  const binds = [search, match.value, match.value, accountStatus, accountStatus, licenseStatus, licenseStatus, channel, channel];
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM account a LEFT JOIN account_license l ON l.account_id = a.id ${where}`).bind(...binds).first();
  const rows = await env.DB.prepare(`SELECT a.id, a.username, a.status, a.created_at, a.updated_at,
      ${effectiveLicenseStatusSql()} AS license_status, l.perpetual, l.expires_at, l.max_devices, l.cloud_quota_bytes, l.features_json,
      l.update_channel, l.version,
      (SELECT COUNT(*) FROM license_redemption ar WHERE ar.account_id = a.id) AS redemption_count,
      (SELECT MAX(ar.redeemed_at) FROM license_redemption ar WHERE ar.account_id = a.id) AS latest_redeemed_at,
      (SELECT ak.key_hint FROM license_redemption ar JOIN license_key ak ON ak.id = ar.key_id
        WHERE ar.account_id = a.id ORDER BY ar.redeemed_at DESC LIMIT 1) AS latest_key_hint,
      (SELECT ak.id FROM license_redemption ar JOIN license_key ak ON ak.id = ar.key_id
        WHERE ar.account_id = a.id ORDER BY ar.redeemed_at DESC LIMIT 1) AS latest_key_id,
      (SELECT COUNT(*) FROM device d WHERE d.account_id = a.id AND d.status = 'active') AS active_devices,
      COALESCE(u.committed_bytes, 0) AS backup_bytes,
      COALESCE(u.committed_bytes, 0) AS committed_bytes,
      COALESCE(u.reserved_bytes, 0) AS reserved_bytes,
      COALESCE(u.committed_bytes, 0) + COALESCE(u.reserved_bytes, 0) AS occupied_bytes
    FROM account a LEFT JOIN account_license l ON l.account_id = a.id
    LEFT JOIN account_backup_usage u ON u.account_id = a.id ${where}
    ORDER BY a.created_at DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ ok: true, accounts: (rows.results || []).map((row) => ({ ...row, features: parseStoredArray(row.features_json) })), total: Number(count?.count || 0), page, pageSize });
}

async function accountDetail(request, env, accountId) {
  await sellerSession(request, env);
  const account = await env.DB.prepare(`SELECT a.id, a.username, a.status, a.created_at, a.updated_at,
    a.must_change_password, a.credential_reset_expires_at,
    ${effectiveLicenseStatusSql()} AS license_status, l.perpetual, l.expires_at, l.max_devices, l.cloud_quota_bytes, l.features_json,
    l.update_channel, l.version,
    (SELECT COUNT(*) FROM license_redemption ar WHERE ar.account_id = a.id) AS redemption_count,
    (SELECT MAX(ar.redeemed_at) FROM license_redemption ar WHERE ar.account_id = a.id) AS latest_redeemed_at
    FROM account a LEFT JOIN account_license l ON l.account_id = a.id WHERE a.id = ?`).bind(accountId).first();
  if (!account) throw new ApiError("ACCOUNT_NOT_FOUND", "未找到客户账号。", 404);
  const [devices, redemptions, backups, audit] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, platform, arch, app_version, status, activated_at, last_seen_at, deactivated_at, transfer_available_at FROM device WHERE account_id = ? ORDER BY last_seen_at DESC LIMIT 100").bind(accountId),
    env.DB.prepare(`SELECT k.id, k.key_hint, k.label, k.duration_unit, k.duration_value, k.fixed_expires_at,
      k.features_json, k.update_channel, k.status, r.redeemed_at, b.name AS batch_name FROM license_redemption r
      JOIN license_key k ON k.id = r.key_id LEFT JOIN license_batch b ON b.id = k.batch_id WHERE r.account_id = ? ORDER BY r.redeemed_at DESC LIMIT 50`).bind(accountId),
    env.DB.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(stored_bytes), 0) AS stored_bytes, MAX(created_at) AS latest_at
      FROM cloud_backup WHERE account_id = ? AND deleted_at IS NULL AND cleanup_requested_at IS NULL`).bind(accountId),
    env.DB.prepare(`SELECT id, seller_email, action, reason, detail_json, created_at FROM seller_audit
      WHERE account_id = ? ORDER BY created_at DESC LIMIT 30`).bind(accountId)
  ]);
  return json({ ok: true, account: { ...account, features: parseStoredArray(account.features_json) }, devices: devices.results || [],
    redemptions: (redemptions.results || []).map((row) => ({ ...row, features: parseStoredArray(row.features_json) })), backup: backups.results?.[0] || {},
    audit: (audit.results || []).map((row) => ({ ...row, detail: JSON.parse(row.detail_json || "{}") })) });
}

async function resetAccountCredentials(request, env, accountId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = cleanReason(body.reason);
  const account = await env.DB.prepare("SELECT id, username, status FROM account WHERE id = ?").bind(accountId).first();
  if (!account || account.status === "deleted") throw new ApiError("ACCOUNT_NOT_FOUND", "未找到可重置的客户账号。", 404);
  const temporaryPassword = formatTemporaryPassword();
  const recoveryCode = formatRecoveryCode();
  const authSalt = randomToken(24);
  const passwordVerifier = await derivePbkdf2Verifier(temporaryPassword, authSalt);
  const passwordHash = await hmacSha256(env.PASSWORD_PEPPER, passwordVerifier);
  const recoveryHash = await hmacSha256(env.RECOVERY_PEPPER, recoveryCode.replace(/[^A-Z0-9]/gi, "").toUpperCase());
  const updatedAt = nowIso();
  const expiresAt = addMs(updatedAt, 24 * 60 * 60 * 1000);
  const authRevision = randomToken(24);
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE account SET auth_salt = ?, password_hash = ?, recovery_hash = ?, auth_kdf = 'pbkdf2-v1',
        must_change_password = 1, credential_reset_expires_at = ?, updated_at = ?, auth_revision = ?,
        security_question = NULL, security_answer_hash = NULL, security_salt = NULL, recovery_mfa_reset_allowed = 1
      WHERE id = ? AND status <> 'deleted'`)
      .bind(authSalt, passwordHash, recoveryHash, expiresAt, updatedAt, authRevision, accountId),
    env.DB.prepare("UPDATE cloud_session SET revoked_at = ?, updated_at = ? WHERE account_id = ? AND revoked_at IS NULL")
      .bind(updatedAt, updatedAt, accountId),
    sellerAuditStatement(env, request, seller, "account-credentials-reset", {
      accountId, reason, targetType: "account-credentials", targetId: accountId,
      detail: { username: account.username, temporaryPasswordExpiresAt: expiresAt, authKdf: "pbkdf2-v1" }
    })
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError("REVISION_CONFLICT", "客户账号已变化，请刷新后重试。", 409);
  return json({ ok: true, account: { id: account.id, username: account.username }, temporaryPassword, recoveryCode, expiresAt }, 201, { "cache-control": "no-store" });
}

async function setAccountStatus(request, env, accountId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 16 * 1024);
  const reason = cleanReason(body.reason);
  const desired = new Set(["active", "suspended"]).has(body.status) ? body.status : "";
  const expected = String(body.expectedStatus || "");
  if (!desired || !new Set(["pending", "active", "suspended"]).has(expected)) throw new ApiError("ACCOUNT_STATUS_INVALID", "客户账号状态无效。", 400);
  const current = await env.DB.prepare("SELECT id, username, status FROM account WHERE id = ?").bind(accountId).first();
  if (!current) throw new ApiError("ACCOUNT_NOT_FOUND", "未找到客户账号。", 404);
  if (current.status !== expected) throw new ApiError("REVISION_CONFLICT", "客户账号状态已变化，请刷新后重试。", 409);
  const now = nowIso();
  const operationId = crypto.randomUUID();
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE account SET status = ?, updated_at = ?, last_status_operation_id = ? WHERE id = ? AND status = ?").bind(desired, now, operationId, accountId, expected),
    env.DB.prepare(`UPDATE cloud_session SET revoked_at = ?, updated_at = ? WHERE account_id = ? AND revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM account WHERE id = ? AND last_status_operation_id = ?)`)
      .bind(now, now, accountId, accountId, operationId),
    auditSql(env, request, seller, desired === "suspended" ? "account-suspended" : "account-reactivated", {
      accountId, reason, targetType: "account", targetId: accountId, detail: { operationId, username: current.username, before: expected, after: desired }
    }, "EXISTS (SELECT 1 FROM account WHERE id = ? AND last_status_operation_id = ?)", [accountId, operationId])
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError("REVISION_CONFLICT", "客户账号状态已变化，请刷新后重试。", 409);
  return json({ ok: true, id: accountId, status: desired });
}

async function adjustLicense(request, env, accountId) {
  const seller = await sellerMutationSession(request, env);
  const body = await parseJson(request, 32 * 1024);
  const reason = cleanReason(body.reason);
  const current = await env.DB.prepare("SELECT * FROM account_license WHERE account_id = ?").bind(accountId).first();
  if (!current) throw new ApiError("LICENSE_NOT_FOUND", "客户尚未取得授权。", 404);
  if (current.status === "revoked") throw new ApiError("LICENSE_REVOKED", "已撤销授权不能直接恢复，请重新发放卡密。", 409);
  const expectedVersion = Number(body.expectedVersion);
  if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(current.version)) throw new ApiError("REVISION_CONFLICT", "客户授权已被其他操作修改，请刷新后重试。", 409);
  const maxDevices = body.maxDevices === undefined ? Number(current.max_devices) : Number(body.maxDevices);
  const quota = body.cloudQuotaBytes === undefined ? Number(current.cloud_quota_bytes) : Number(body.cloudQuotaBytes);
  const featureRows = body.features === undefined ? parseStoredArray(current.features_json) : features(body.features);
  const channel = body.updateChannel === undefined ? current.update_channel : String(body.updateChannel);
  if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 100) throw new ApiError("LICENSE_DEVICE_LIMIT_INVALID", "设备数必须为 1 到 100。", 400);
  if (!Number.isSafeInteger(quota) || quota < 10 * 1024 * 1024 || quota > 100 * 1024 * 1024 * 1024) throw new ApiError("LICENSE_QUOTA_INVALID", "云空间必须在 10 MB 到 100 GB 之间。", 400);
  if (!CHANNEL_SET.has(channel)) throw new ApiError("LICENSE_CHANNEL_INVALID", "更新渠道无效。", 400);
  const activeDevices = Number((await env.DB.prepare("SELECT COUNT(*) AS count FROM device WHERE account_id = ? AND status = 'active'").bind(accountId).first())?.count || 0);
  if (maxDevices < activeDevices) throw new ApiError("LICENSE_DEVICE_PLAN_TOO_SMALL", "设备上限不能低于当前活跃设备数，请先解绑设备。", 409, { activeDevices });
  const usage = await env.DB.prepare(`SELECT committed_bytes, reserved_bytes
    FROM account_backup_usage WHERE account_id = ?`).bind(accountId).first();
  const committedBytes = Number(usage?.committed_bytes || 0);
  const reservedBytes = Number(usage?.reserved_bytes || 0);
  if (quota < committedBytes + reservedBytes) {
    throw new ApiError("CLOUD_QUOTA_PLAN_TOO_SMALL", "云空间不能低于当前已完成备份与上传中预留的总占用。", 409, {
      committedBytes,
      reservedBytes,
      occupiedBytes: committedBytes + reservedBytes,
      quotaBytes: quota
    });
  }
  let expiresAt = current.expires_at;
  if (body.expiresAt !== undefined) {
    if (current.perpetual) throw new ApiError("PERPETUAL_LICENSE_IMMUTABLE", "永久授权不能直接改为临时授权。", 409);
    const parsed = new Date(body.expiresAt);
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) throw new ApiError("LICENSE_EXPIRY_INVALID", "新的到期时间必须晚于当前时间。", 400);
    expiresAt = parsed.toISOString();
  }
  if (body.expiresAt === undefined && body.maxDevices === undefined && body.cloudQuotaBytes === undefined
    && body.features === undefined && body.updateChannel === undefined) throw new ApiError("LICENSE_ADJUSTMENT_EMPTY", "没有需要调整的授权字段。", 400);
  const nextStatus = current.perpetual || new Date(expiresAt || 0).getTime() > Date.now() ? "active" : current.status;
  const updatedAt = nowIso();
  const after = { status: nextStatus, perpetual: Boolean(current.perpetual), expiresAt, maxDevices, cloudQuotaBytes: quota,
    features: featureRows, updateChannel: channel, version: expectedVersion + 1 };
  const operationId = crypto.randomUUID();
  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare(`UPDATE account_license SET status = ?, expires_at = ?, max_devices = ?, cloud_quota_bytes = ?,
        features_json = ?, update_channel = ?, version = version + 1, updated_at = ?, last_operation_id = ? WHERE account_id = ? AND version = ?
          AND ? >= (SELECT COUNT(*) FROM device WHERE account_id = account_license.account_id AND status = 'active')`)
        .bind(nextStatus, expiresAt, maxDevices, quota, JSON.stringify(featureRows), channel, updatedAt, operationId, accountId, expectedVersion, maxDevices),
      auditSql(env, request, seller, "license-adjusted", {
        accountId, reason, targetType: "account-license", targetId: accountId,
        detail: { operationId, before: { ...current, features: parseStoredArray(current.features_json) }, after }
      }, "EXISTS (SELECT 1 FROM account_license WHERE account_id = ? AND last_operation_id = ?)", [accountId, operationId])
    ]);
  } catch (error) {
    if (String(error?.message || error).includes("CLOUD_QUOTA_PLAN_TOO_SMALL")) {
      throw new ApiError("CLOUD_QUOTA_PLAN_TOO_SMALL", "云空间不能低于当前已占用空间。", 409, {
        committedBytes,
        reservedBytes,
        occupiedBytes: committedBytes + reservedBytes,
        quotaBytes: quota
      });
    }
    throw error;
  }
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError("REVISION_CONFLICT", "客户授权已被其他操作修改，请刷新后重试。", 409);
  return json({ ok: true, accountId, license: after });
}

async function listDevices(request, env) {
  await sellerSession(request, env);
  const url = new URL(request.url);
  const { page, pageSize, offset } = pageValues(url);
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
  const status = String(url.searchParams.get("status") || "");
  const match = cloudSearchTerm(search);
  const where = `WHERE (? = '' OR ${match.sql('d.name')} OR ${match.sql('d.install_id')} OR ${match.sql('a.username')} OR ${match.sql('d.app_version')})
    AND (? = '' OR d.status = ?)`;
  const binds = [search, match.value, match.value, match.value, match.value, status, status];
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM device d JOIN account a ON a.id = d.account_id ${where}`).bind(...binds).first();
  const rows = await env.DB.prepare(`SELECT d.id, d.account_id, a.username, d.install_id, d.name, d.platform, d.arch,
    d.app_version, d.status, d.activated_at, d.last_seen_at, d.deactivated_at, d.transfer_available_at
    FROM device d JOIN account a ON a.id = d.account_id ${where} ORDER BY d.last_seen_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, pageSize, offset).all();
  return json({ ok: true, devices: rows.results || [], total: Number(count?.count || 0), page, pageSize });
}

async function listReleases(request, env) {
  await sellerSession(request, env);
  const url = new URL(request.url);
  const { page, pageSize, offset } = pageValues(url);
  const channel = String(url.searchParams.get("channel") || "");
  const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM release WHERE (? = '' OR channel = ?)").bind(channel, channel).first();
  const rows = await env.DB.prepare(`SELECT id, version, channel, platform, arch, notes, minimum_supported_version,
    mandatory, file_size, published_at FROM release WHERE (? = '' OR channel = ?)
    ORDER BY published_at DESC LIMIT ? OFFSET ?`).bind(channel, channel, pageSize, offset).all();
  return json({ ok: true, releases: rows.results || [], total: Number(count?.count || 0), page, pageSize });
}

async function listAudit(request, env) {
  await sellerSession(request, env);
  const url = new URL(request.url);
  const { page, pageSize, offset } = pageValues(url);
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 80);
  const action = String(url.searchParams.get("action") || "").trim().slice(0, 80);
  const match = cloudSearchTerm(search);
  const where = `WHERE (? = '' OR ${match.sql('s.seller_email')} OR ${match.sql('s.reason')} OR ${match.sql('a.username')} OR ${match.sql('s.target_id')})
    AND (? = '' OR s.action = ?)`;
  const binds = [search, match.value, match.value, match.value, match.value, action, action];
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM seller_audit s LEFT JOIN account a ON a.id = s.account_id ${where}`).bind(...binds).first();
  const rows = await env.DB.prepare(`SELECT s.id, s.seller_email, s.action, s.account_id, a.username, s.backup_id,
    s.reason, s.ip, s.detail_json, s.created_at, s.target_type, s.target_id FROM seller_audit s
    LEFT JOIN account a ON a.id = s.account_id ${where} ORDER BY s.created_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, pageSize, offset).all();
  return json({ ok: true, audit: (rows.results || []).map((row) => ({ ...row, detail: JSON.parse(row.detail_json || "{}") })), total: Number(count?.count || 0), page, pageSize });
}

async function systemStatus(request, env) {
  const seller = await sellerSession(request, env);
  const database = await env.DB.prepare("SELECT 1 AS ok").first();
  return json({ ok: true, environment: env.ENVIRONMENT || "unknown", sellerEmail: seller.email,
    database: Boolean(database?.ok), licenseSigningKeyId: env.LICENSE_SIGNING_KEY_ID,
    backupKeyId: env.BACKUP_KEY_ID, offlineLeaseDays: Number(env.OFFLINE_LEASE_DAYS || 30),
    defaultCloudQuotaBytes: Number(env.DEFAULT_CLOUD_QUOTA_BYTES || 524288000) });
}

async function reauthStatus(request, env) {
  await sellerSession(request, env, { sensitive: true });
  return json({ ok: true });
}

export async function handleSellerConsole(request, env, pathname) {
  if (request.method === "GET" && pathname === "/v1/seller/reauth-status") return reauthStatus(request, env);
  if (request.method === "GET" && pathname === "/v1/seller/dashboard") return dashboard(request, env);
  if (request.method === "GET" && pathname === "/v1/seller/license-plans") return listPlans(request, env);
  if (request.method === "POST" && pathname === "/v1/seller/license-plans") return createPlan(request, env);
  const plan = routeMatch(pathname, "/v1/seller/license-plans/:planId");
  if (request.method === "PATCH" && plan) return updatePlan(request, env, plan.planId);
  if (request.method === "POST" && pathname === "/v1/seller/license-key-batches") return createBatch(request, env);
  if (request.method === "GET" && pathname === "/v1/seller/license-key-batches") return listBatches(request, env);
  const batchDisable = routeMatch(pathname, "/v1/seller/license-key-batches/:batchId/disable");
  if (request.method === "POST" && batchDisable) return disableBatch(request, env, batchDisable.batchId);
  if (request.method === "GET" && pathname === "/v1/seller/license-keys") return listKeys(request, env);
  const keyDetailMatch = routeMatch(pathname, "/v1/seller/license-keys/:keyId");
  if (request.method === "GET" && keyDetailMatch) return keyDetail(request, env, keyDetailMatch.keyId);
  const key = routeMatch(pathname, "/v1/seller/license-keys/:keyId/status");
  if (request.method === "PATCH" && key) return setKeyStatus(request, env, key.keyId);
  if (request.method === "GET" && pathname === "/v1/seller/accounts") return listAccounts(request, env);
  const account = routeMatch(pathname, "/v1/seller/accounts/:accountId");
  if (request.method === "GET" && account) return accountDetail(request, env, account.accountId);
  const accountStatus = routeMatch(pathname, "/v1/seller/accounts/:accountId/status");
  if (request.method === "PATCH" && accountStatus) return setAccountStatus(request, env, accountStatus.accountId);
  const license = routeMatch(pathname, "/v1/seller/accounts/:accountId/license");
  if (request.method === "PATCH" && license) return adjustLicense(request, env, license.accountId);
  const credentials = routeMatch(pathname, "/v1/seller/accounts/:accountId/credentials/reset");
  if (request.method === "POST" && credentials) return resetAccountCredentials(request, env, credentials.accountId);
  if (request.method === "GET" && pathname === "/v1/seller/devices") return listDevices(request, env);
  if (request.method === "GET" && pathname === "/v1/seller/releases") return listReleases(request, env);
  if (request.method === "GET" && pathname === "/v1/seller/audit") return listAudit(request, env);
  if (request.method === "GET" && pathname === "/v1/seller/system") return systemStatus(request, env);
  return null;
}
