const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class ApiError extends Error {
  constructor(code, message, status = 400, detail = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function addMs(iso, amount) {
  return new Date(utcTimestamp(iso) + amount).toISOString();
}

export function utcTimestamp(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  let source = String(value ?? "").trim();
  if (!source) return NaN;
  if (/^\d{4}\-\d{2}\-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(source)) source = source.replace(" ", "T") + "Z";
  return Date.parse(source);
}

export function utcIso(value) {
  const timestamp = utcTimestamp(value);
  if (!Number.isFinite(timestamp)) throw new ApiError("UTC_TIME_INVALID", "无效的 UTC 时间。", 400);
  return new Date(timestamp).toISOString();
}

export function normalizeUsername(value) {
  return String(value || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeLicenseKey(value) {
  return String(value || "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function normalizeRecoveryCode(value) {
  return String(value || "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function base64UrlEncode(value) {
  const bytes = value instanceof Uint8Array ? value : encoder.encode(String(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4 || 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function randomBytes(length = 32) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomToken(length = 32) {
  return base64UrlEncode(randomBytes(length));
}

export function formatRecoveryCode() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(20);
  let value = "";
  for (let index = 0; index < 20; index += 1) value += alphabet[bytes[index] % alphabet.length];
  return `BC-${value.slice(0, 5)}-${value.slice(5, 10)}-${value.slice(10, 15)}-${value.slice(15, 20)}`;
}

export function formatLicenseKey() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(25);
  let value = "";
  for (let index = 0; index < 25; index += 1) value += alphabet[bytes[index] % alphabet.length];
  return `BM-${value.slice(0, 5)}-${value.slice(5, 10)}-${value.slice(10, 15)}-${value.slice(15, 20)}-${value.slice(20, 25)}`;
}

export async function sha256(value) {
  const bytes = value instanceof Uint8Array ? value : encoder.encode(String(value));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function hmacSha256(secret, value) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = value instanceof Uint8Array ? value : encoder.encode(String(value));
  return base64UrlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes)));
}

export function constantTimeEqual(left, right) {
  const a = encoder.encode(String(left || ""));
  const b = encoder.encode(String(right || ""));
  let mismatch = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) mismatch |= (a[index % (a.length || 1)] || 0) ^ (b[index % (b.length || 1)] || 0);
  return mismatch === 0;
}

export async function parseJson(request, maxBytes = 128 * 1024) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > maxBytes) throw new ApiError("BODY_TOO_LARGE", "请求内容过大。", 413);
  const chunks = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || 0);
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ApiError("BODY_TOO_LARGE", "请求内容过大。", 413);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = decoder.decode(bytes);
  try {
    const value = JSON.parse(text || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object required");
    return value;
  } catch (_error) {
    throw new ApiError("INVALID_JSON", "请求格式无效。", 400);
  }
}

export function requestIp(request) {
  return String(request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "").split(",")[0].trim();
}

export function json(value, status = 200, headers = {}) {
  const expiryFields = new Set(["expires_at", "fixed_expires_at", "expiresAt", "fixedExpiresAt", "licenseExpiresAt", "offlineUntil"]);
  return new Response(JSON.stringify(value, (key, entry) => expiryFields.has(key) && typeof entry === "string" && Number.isFinite(utcTimestamp(entry)) ? utcIso(entry) : entry), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

export function errorResponse(error, requestId = "") {
  const apiError = error instanceof ApiError ? error : new ApiError("INTERNAL_ERROR", "服务暂时不可用。", 500);
  if (!(error instanceof ApiError)) console.error(JSON.stringify({ event: "unhandled-error", requestId, name: error?.name || "Error", code: "INTERNAL_ERROR" }));
  return json({ ok: false, error: { code: apiError.code, message: apiError.message, detail: apiError.detail }, requestId }, apiError.status);
}

export async function rateLimit(env, key, limit, windowSeconds) {
  const now = nowIso();
  const started = addMs(now, -windowSeconds * 1000);
  const row = await env.DB.prepare(`INSERT INTO rate_limit (bucket_key, window_started_at, request_count)
    VALUES (?, ?, 1)
    ON CONFLICT(bucket_key) DO UPDATE SET
      window_started_at = CASE WHEN rate_limit.window_started_at < ? THEN excluded.window_started_at ELSE rate_limit.window_started_at END,
      request_count = CASE WHEN rate_limit.window_started_at < ? THEN 1 ELSE rate_limit.request_count + 1 END
    RETURNING request_count, window_started_at`).bind(key, now, started, started).first();
  if (Number(row?.request_count || 0) > limit) throw new ApiError("RATE_LIMITED", "请求过于频繁，请稍后重试。", 429);
}

export async function createSessionMaterial(env, accountId, options = {}) {
  const accessToken = randomToken(32);
  const refreshToken = randomToken(48);
  const accessHash = await hmacSha256(env.AUTH_TOKEN_PEPPER, accessToken);
  const refreshHash = await hmacSha256(env.AUTH_TOKEN_PEPPER, refreshToken);
  const createdAt = nowIso();
  const accessExpiresAt = addMs(createdAt, 60 * 60 * 1000);
  const refreshExpiresAt = addMs(createdAt, 30 * 24 * 60 * 60 * 1000);
  const id = crypto.randomUUID();
  const familyId = String(options.familyId || id);
  return {
    accountId,
    id,
    familyId,
    accessHash,
    refreshHash,
    accessExpiresAt,
    refreshExpiresAt,
    createdAt,
    session: { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt }
  };
}

export function sessionInsertStatement(env, material, conditionSql = "", conditionBinds = []) {
  const condition = String(conditionSql || "").trim();
  const sql = condition
    ? `INSERT INTO cloud_session
      (id, account_id, family_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${condition}`
    : `INSERT INTO cloud_session
    (id, account_id, family_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  return env.DB.prepare(sql).bind(
    material.id,
    material.accountId,
    material.familyId,
    material.accessHash,
    material.refreshHash,
    material.accessExpiresAt,
    material.refreshExpiresAt,
    material.createdAt,
    material.createdAt,
    ...conditionBinds
  );
}

export async function issueSession(env, accountId) {
  const material = await createSessionMaterial(env, accountId);
  await sessionInsertStatement(env, material).run();
  return material.session;
}

export async function accountSession(request, env, options = {}) {
  const authorization = String(request.headers.get("authorization") || "");
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) throw new ApiError("AUTH_REQUIRED", "请先登录云账号。", 401);
  const hash = await hmacSha256(env.AUTH_TOKEN_PEPPER, token);
  const row = await env.DB.prepare(`SELECT s.id AS session_id, s.account_id, s.family_id, s.access_expires_at,
      a.username, a.status AS account_status, a.must_change_password, a.credential_reset_expires_at,
      CASE WHEN a.security_question IS NOT NULL AND a.security_answer_hash IS NOT NULL AND a.security_salt IS NOT NULL THEN 1 ELSE 0 END AS security_question_configured,
      a.auth_revision
    FROM cloud_session s JOIN account a ON a.id = s.account_id
    WHERE s.access_hash = ? AND s.revoked_at IS NULL`).bind(hash).first();
  if (!row || row.account_status === "deleted" || new Date(row.access_expires_at).getTime() <= Date.now()) {
    throw new ApiError("SESSION_EXPIRED", "云账号登录已过期。", 401);
  }
  if (row.account_status === "suspended") {
    throw new ApiError("ACCOUNT_SUSPENDED", "云账号已被暂停，请联系服务方。", 403);
  }
  if (row.must_change_password && !options.allowPasswordChangeRequired) {
    throw new ApiError("PASSWORD_CHANGE_REQUIRED", "请先在桌面软件完成临时密码修改。", 403,
      { credentialResetExpiresAt: row.credential_reset_expires_at || null });
  }
  return row;
}

export async function deviceForSession(env, accountId, installId, requireActive = true) {
  const row = await env.DB.prepare("SELECT * FROM device WHERE account_id = ? AND install_id = ?").bind(accountId, String(installId || "")).first();
  if (!row || (requireActive && row.status !== "active")) throw new ApiError("DEVICE_NOT_ACTIVE", "当前设备未激活。", 403);
  return row;
}

export async function sellerSession(request, env, options = {}) {
  if (env.ENVIRONMENT !== "production" && env.SELLER_TEST_TOKEN) {
    const supplied = String(request.headers.get("x-seller-test-token") || "");
    if (constantTimeEqual(supplied, env.SELLER_TEST_TOKEN)) return { email: env.SELLER_EMAIL || "developer@example.com" };
  }
  const assertion = String(request.headers.get("CF-Access-Jwt-Assertion") || "");
  if (!assertion || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) throw new ApiError("SELLER_AUTH_REQUIRED", "卖方后台身份验证失败。", 401);
  const parts = assertion.split(".");
  if (parts.length !== 3) throw new ApiError("SELLER_AUTH_INVALID", "卖方身份令牌无效。", 401);
  const header = JSON.parse(decoder.decode(base64UrlDecode(parts[0])));
  const payload = JSON.parse(decoder.decode(base64UrlDecode(parts[1])));
  if (header.alg !== "RS256") throw new ApiError("SELLER_AUTH_INVALID", "卖方身份令牌算法无效。", 401);
  const teamOrigin = String(env.ACCESS_TEAM_DOMAIN || "").startsWith("https://")
    ? String(env.ACCESS_TEAM_DOMAIN).replace(/\/$/, "")
    : `https://${env.ACCESS_TEAM_DOMAIN}`;
  const certUrl = `${teamOrigin}/cdn-cgi/access/certs`;
  const cache = caches.default;
  let certResponse = await cache.match(certUrl);
  if (!certResponse) {
    certResponse = await fetch(certUrl, { headers: { accept: "application/json" } });
    if (!certResponse.ok) throw new ApiError("SELLER_AUTH_UNAVAILABLE", "无法验证卖方身份。", 503);
    const cached = new Response(certResponse.body, certResponse);
    cached.headers.set("cache-control", "public, max-age=3600");
    await cache.put(certUrl, cached.clone());
    certResponse = cached;
  }
  const jwks = await certResponse.json();
  const jwk = (jwks.keys || []).find((item) => item.kid === header.kid);
  if (!jwk) throw new ApiError("SELLER_AUTH_INVALID", "卖方身份签名无效。", 401);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64UrlDecode(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`));
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const email = String(payload.email || "").toLowerCase();
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!valid || !audiences.includes(env.ACCESS_AUD) || payload.iss !== teamOrigin
    || Number(payload.exp || 0) <= nowSeconds || Number(payload.nbf || 0) > nowSeconds + 60
    || email !== String(env.SELLER_EMAIL || "").toLowerCase()) {
    throw new ApiError("SELLER_AUTH_INVALID", "卖方身份令牌无效。", 401);
  }
  if (options.sensitive) {
    const maxAge = Math.max(60, Number(env.SELLER_SENSITIVE_AUTH_MAX_AGE_SECONDS || 600));
    if (!Number(payload.iat || 0) || nowSeconds - Number(payload.iat) > maxAge) {
      throw new ApiError("SELLER_REAUTH_REQUIRED", "该敏感操作需要重新完成卖方身份验证。", 401);
    }
  }
  return { email, issuedAt: Number(payload.iat || 0) };
}

export async function sellerMutationSession(request, env, options = {}) {
  const seller = await sellerSession(request, env, { ...options, sensitive: options.sensitive !== false });
  if (env.ENVIRONMENT !== "production" && env.SELLER_TEST_TOKEN
    && constantTimeEqual(String(request.headers.get("x-seller-test-token") || ""), env.SELLER_TEST_TOKEN)) {
    return seller;
  }
  const origin = String(request.headers.get("origin") || "").replace(/\/$/, "");
  const expected = String(env.ADMIN_ORIGIN || "").replace(/\/$/, "");
  if (!origin || !expected || origin !== expected) {
    throw new ApiError("SELLER_ORIGIN_REQUIRED", "卖方写操作来源验证失败。", 403);
  }
  return seller;
}

export function sellerAuditStatement(env, request, seller, action, values = {}) {
  const condition = String(values.conditionSql || "").trim();
  const sql = condition ? `INSERT INTO seller_audit
    (id, seller_email, action, account_id, backup_id, reason, ip, detail_json, created_at, target_type, target_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${condition}` : `INSERT INTO seller_audit
    (id, seller_email, action, account_id, backup_id, reason, ip, detail_json, created_at, target_type, target_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  return env.DB.prepare(sql)
    .bind(
      crypto.randomUUID(), seller.email, action, values.accountId || null, values.backupId || null,
      String(values.reason || "").trim(), requestIp(request), JSON.stringify(values.detail || {}), nowIso(),
      values.targetType || null, values.targetId || null, ...(values.conditionBinds || [])
    );
}

export async function sellerAudit(env, request, seller, action, values = {}) {
  await sellerAuditStatement(env, request, seller, action, values).run();
}

export function routeMatch(pathname, pattern) {
  const names = [];
  const source = pattern.split("/").map((part) => {
    if (!part.startsWith(":")) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    names.push(part.slice(1));
    return "([^/]+)";
  }).join("/");
  const match = pathname.match(new RegExp(`^${source}$`));
  if (!match) return null;
  return Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1])]));
}

export function corsHeaders(request, env) {
  const origin = String(request.headers.get("origin") || "");
  const allowed = String(env.ADMIN_ORIGIN || "").trim();
  if (!origin || !allowed || origin !== allowed) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": "authorization,content-type,cf-access-jwt-assertion,x-seller-test-token,x-backup-sha256",
    "access-control-max-age": "600",
    vary: "Origin"
  };
}
