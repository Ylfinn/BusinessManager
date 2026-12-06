import {
  ApiError,
  accountSession,
  addMs,
  constantTimeEqual,
  hmacSha256,
  json,
  nowIso,
  parseJson,
  randomToken,
  rateLimit,
  requestIp,
  routeMatch
} from "./core.js";
import { dashboardReauth } from "./auth.js";
import { dashboardSnapshotQuery, dashboardSyncSnapshotStatus, liveSupportsDashboardQuery } from "./dashboard-query.js";
import { syncSalesProjection, salesProjectionState, querySalesProjection } from "./dashboard-sales.js";
import { salesPeriodRange } from "../../../src/shared/dashboard-sales-protocol.mjs";
import { csvCell } from "./csv.js";
import {supportsMoneyV2,supportsOrderPricing,validateMoneySnapshot,financialKey,supportedCurrencies} from './dashboard-money.js';

const encoder = new TextEncoder();
const MODULES = new Set([
  "dashboardBootstrap",
  "inventorySituation", "inventoryWarn", "dailySales", "dailySalesItemSummary", "salesRanking", "salesRepStats",
  "merchandisingStats", "customerArrears", "customerAccounts", "commissionStats", "financeAnnualSummary",
  "mobileOrders", "mobileReturns", "mobileCustomers", "goodsManage", "inventoryMaintain", "stockHistory",
  "financeBalances", "financeLedger", "auditLog"
]);
const CONTACT_KEYS = /^(phone|mobile|address|contact|email)$/i;
const SECRET_KEYS = /password|secret|token|private|recovery|credential|authsalt|auth_salt/i;

function assertDashboardProxy(request, env) {
  const configured = String(env.DASHBOARD_PROXY_SECRET || "");
  const supplied = String(request.headers.get("x-dashboard-proxy-secret") || "");
  if (env.ENVIRONMENT !== "development" && (!configured || !constantTimeEqual(supplied, configured))) {
    throw new ApiError("DASHBOARD_PROXY_REQUIRED", "云端后台代理身份验证失败。", 403);
  }
}

function assertTenantHost(request, env, tenant) {
  if (env.ENVIRONMENT === "development") return;
  const supplied = String(request.headers.get("x-dashboard-host") || request.headers.get("host") || "").split(":")[0].toLowerCase();
  const root = String(env.DASHBOARD_ROOT_DOMAIN || "app.falleaf.cc.cd").replace(/^\.+|\.+$/g, "").toLowerCase();
  const expected = `${String(tenant?.tenant_slug || "").toLowerCase()}.${root}`;
  const stagingSharedHost = env.ENVIRONMENT === "staging" && root === "staging-dashboard.falleaf.cc.cd";
  if (!supplied || (!stagingSharedHost && (!expected || supplied !== expected)) || (stagingSharedHost && supplied !== root && supplied !== expected)) {
    throw new ApiError("DASHBOARD_TENANT_HOST_MISMATCH", "云端后台租户地址与账号不匹配。", 403);
  }
}

function dashboardUrl(env, tenant) {
  const root = String(env.DASHBOARD_ROOT_DOMAIN || "app.falleaf.cc.cd").replace(/^\.+|\.+$/g, "");
  const sharedStaging = env.ENVIRONMENT === "staging" && root === "staging-dashboard.falleaf.cc.cd";
  return `https://${sharedStaging ? root : `${String(tenant?.tenant_slug || "").toLowerCase()}.${root}`}`;
}

function base32(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const normalized = String(value || "").toUpperCase().replace(/=+$/g, "").replace(/[^A-Z2-7]/g, "");
  let bits = "";
  for (const char of normalized) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(parseInt(bits.slice(index, index + 8), 2));
  return new Uint8Array(bytes);
}

function base32Encode(bytes) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  let output = "";
  for (let index = 0; index < bits.length; index += 5) output += alphabet[parseInt(bits.slice(index, index + 5).padEnd(5, "0"), 2)];
  return output;
}

function base64Url(bytes) {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value) {
  const padded = String(value || "").replace(/-/g, "+").replace(/_/g, "/") + "===";
  const raw = atob(padded.slice(0, padded.length - (padded.length % 4 || 4)));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

function dashboardProofMessage(request, proof) {
  return JSON.stringify({
    method: request.method.toUpperCase(),
    pathname: new URL(request.url).pathname,
    installId: String(proof.installId || ""),
    bodyHash: String(proof.bodyHash || ""),
    proofTimestamp: String(proof.proofTimestamp || ""),
    proofNonce: String(proof.proofNonce || "")
  });
}

async function verifyDashboardDeviceRequest(request, env, session, envelope, options = {}) {
  const payload = envelope?.payload;
  const proof = envelope?.deviceProof;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !proof || typeof proof !== "object") {
    throw new ApiError("DASHBOARD_DEVICE_PROOF_REQUIRED", "缺少主电脑设备签名。", 401);
  }
  const installId = String(proof.installId || "").trim();
  const bodyHash = String(proof.bodyHash || "").trim();
  const proofNonce = String(proof.proofNonce || "").trim();
  const signature = String(proof.signature || "").trim();
  const proofTime = new Date(String(proof.proofTimestamp || "")).getTime();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(installId) || !/^[A-Za-z0-9_-]{40,128}$/.test(bodyHash)
    || !/^[A-Za-z0-9_-]{24,128}$/.test(proofNonce) || !/^[A-Za-z0-9_-]{32,256}$/.test(signature)) {
    throw new ApiError("DASHBOARD_DEVICE_PROOF_INVALID", "主电脑设备签名无效。", 401);
  }
  if (!Number.isFinite(proofTime) || Math.abs(Date.now() - proofTime) > 5 * 60 * 1000) {
    throw new ApiError("DASHBOARD_DEVICE_PROOF_EXPIRED", "主电脑设备签名已过期。", 401);
  }
  const calculatedHash = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(payload)))));
  if (!constantTimeEqual(bodyHash, calculatedHash)) throw new ApiError("DASHBOARD_DEVICE_BODY_INVALID", "主电脑请求摘要无效。", 401);
  const device = await env.DB.prepare(`SELECT id, install_id, public_key_jwk, app_version FROM device
    WHERE account_id = ? AND install_id = ? AND status = 'active'`).bind(session.account_id, installId).first();
  let publicJwk;
  try { publicJwk = JSON.parse(device?.public_key_jwk || "{}"); } catch (_error) { publicJwk = {}; }
  if (!device || publicJwk.kty !== "OKP" || publicJwk.crv !== "Ed25519" || !publicJwk.x) {
    throw new ApiError("DASHBOARD_DEVICE_NOT_ACTIVE", "主电脑设备身份无效或已停用。", 403);
  }
  const key = await crypto.subtle.importKey("jwk", publicJwk, { name: "Ed25519" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("Ed25519", key, fromBase64Url(signature), encoder.encode(dashboardProofMessage(request, proof)));
  if (!valid) throw new ApiError("DASHBOARD_DEVICE_PROOF_INVALID", "主电脑设备签名验证失败。", 401);
  if (options.requirePrimary) {
    const tenant = await tenantForAccount(env, session.account_id);
    if (!tenant.desktop_public_key || !constantTimeEqual(tenant.desktop_public_key, device.public_key_jwk)) {
      throw new ApiError("DASHBOARD_PRIMARY_DEVICE_REQUIRED", "当前设备不是该公司的云端后台主电脑。", 403);
    }
  }
  return {
    payload,
    device,
    proofTimestamp: String(proof.proofTimestamp),
    nonceStatement: env.DB.prepare("INSERT INTO device_nonce (nonce, expires_at, created_at) VALUES (?, ?, ?)")
      .bind(proofNonce, addMs(String(proof.proofTimestamp), 10 * 60 * 1000), nowIso())
  };
}

function dashboardWriteError(error) {
  const message = String(error?.message || error || "");
  if (/device_nonce|UNIQUE constraint failed: device_nonce/i.test(message)) {
    return new ApiError("DASHBOARD_DEVICE_PROOF_REPLAYED", "主电脑设备签名已经使用。", 409);
  }
  if (/dashboard_sync_event.*UNIQUE|UNIQUE constraint failed: dashboard_sync_event/i.test(message)) {
    return new ApiError("DASHBOARD_SYNC_CONFLICT", "云端镜像同步状态已经变化，请重新校准。", 409);
  }
  return error;
}

async function mfaKey(env) {
  const configured = String(env.DASHBOARD_MFA_KEY || "");
  const bytes = configured ? fromBase64Url(configured) : new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(String(env.PASSWORD_PEPPER || "dashboard-mfa"))));
  return crypto.subtle.importKey("raw", bytes.slice(0, 32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptSecret(env, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await mfaKey(env);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(secret)));
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv); combined.set(ciphertext, iv.length);
  return base64Url(combined);
}

async function decryptSecret(env, value) {
  const combined = fromBase64Url(value);
  if (combined.length < 13) throw new ApiError("DASHBOARD_MFA_INVALID", "二次验证配置无效。", 503);
  const key = await mfaKey(env);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: combined.slice(0, 12) }, key, combined.slice(12));
  return new TextDecoder().decode(plaintext);
}

async function totpCode(secret, counter) {
  const key = await crypto.subtle.importKey("raw", base32(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setUint32(4, counter, false);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, buffer));
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 1000000).padStart(6, "0");
}

async function verifyTotp(secret, supplied) {
  const code = String(supplied || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return false;
  const counter = Math.floor(Date.now() / 30000);
  for (let delta = -1; delta <= 1; delta += 1) {
    if (code === await totpCode(secret, counter + delta)) return true;
  }
  return false;
}

async function mfaState(env, session) {
  const factor = await env.DB.prepare("SELECT enabled, pending_expires_at FROM dashboard_mfa_factor WHERE account_id = ?").bind(session.account_id).first();
  const verified = await env.DB.prepare("SELECT verified_at FROM dashboard_mfa_session WHERE session_id = ? AND account_id = ?").bind(session.session_id, session.account_id).first();
  const verifiedAt = verified?.verified_at || null;
  const recent = Boolean(verifiedAt && Date.now() - new Date(verifiedAt).getTime() < 10 * 60 * 1000);
  return {
    configured: Boolean(factor),
    enabled: Number(factor?.enabled || 0) === 1,
    pending: Boolean(factor && Number(factor.enabled || 0) !== 1 && factor.pending_expires_at
      && new Date(factor.pending_expires_at).getTime() > Date.now()),
    verified: Boolean(verifiedAt),
    recent,
    verifiedAt
  };
}

async function requireMfa(request, env, session) {
  const state = await mfaState(env, session);
  if (state.enabled && !state.verified) throw new ApiError("DASHBOARD_MFA_REQUIRED", "请先完成云端后台二次验证。", 401, state);
  return state;
}

async function requireRecentPassword(env, session) {
  const row = await env.DB.prepare("SELECT verified_at FROM dashboard_password_session WHERE session_id = ? AND account_id = ?")
    .bind(session.session_id, session.account_id).first();
  const verifiedAt = row?.verified_at || null;
  if (!verifiedAt || Date.now() - new Date(verifiedAt).getTime() >= 10 * 60 * 1000) {
    throw new ApiError("DASHBOARD_PASSWORD_REAUTH_REQUIRED", "该敏感操作需要在 10 分钟内重新验证密码。", 428);
  }
  return verifiedAt;
}

function addMinutes(iso, minutes) {
  return addMs(iso, minutes * 60 * 1000);
}

function safeModule(value) {
  const module = String(value || "").trim();
  if (!MODULES.has(module)) throw new ApiError("DASHBOARD_MODULE_UNSUPPORTED", "不支持的云端后台查询模块。", 400);
  return module;
}

function safeJson(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.slice(0, 10000).map((item) => safeJson(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if ((SECRET_KEYS.test(key)&&!financialKey(key,item)) || CONTACT_KEYS.test(key)) continue;
    if(typeof item==='string'&&(/(?:Json|_json)$/i.test(key)||['before','after','detail'].includes(key)&&/^[\[{]/.test(item))){
      try{result[key]=JSON.stringify(safeJson(JSON.parse(item),depth+1));}catch{result[key]='[历史结构数据无法安全解析]';}continue;
    }
    result[key] = safeJson(item, depth + 1);
  }
  return result;
}

function pagedPayload(request, payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.rows)) return payload;
  const url = new URL(request.url);
  const requestedPage = Math.trunc(Number(url.searchParams.get("page") || payload.page || 1));
  const requestedSize = Math.trunc(Number(url.searchParams.get("pageSize") || payload.pageSize || 50));
  const pageSize = Math.min(200, Math.max(1, Number.isSafeInteger(requestedSize) ? requestedSize : 50));
  const availableTotal = payload.rows.length;
  const reportedTotal = Math.max(availableTotal, Number(payload.reportedTotal ?? payload.total ?? 0));
  const truncated = payload.truncated === true || reportedTotal > availableTotal;
  const total = availableTotal;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safeRequestedPage = Math.max(1, Number.isSafeInteger(requestedPage) ? requestedPage : 1);
  const page = Math.min(safeRequestedPage, pageCount);
  const offset = (page - 1) * pageSize;
  return { ...payload, rows: payload.rows.slice(offset, offset + pageSize), total, reportedTotal, availableTotal,
    truncated, page, pageSize, pageCount };
}

function slug() {
  return `c-${randomToken(5).toLowerCase()}`;
}

async function tenantForAccount(env, accountId) {
  let tenant = await env.DB.prepare("SELECT * FROM dashboard_tenant WHERE account_id = ?").bind(accountId).first();
  if (tenant) return tenant;
  const createdAt = nowIso();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const candidate = slug();
    try {
      await env.DB.prepare(`INSERT INTO dashboard_tenant
        (account_id, tenant_slug, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)`)
        .bind(accountId, candidate, createdAt, createdAt).run();
      tenant = await env.DB.prepare("SELECT * FROM dashboard_tenant WHERE account_id = ?").bind(accountId).first();
      return tenant;
    } catch (error) {
      if (!String(error?.message || "").toLowerCase().includes("unique")) throw error;
      tenant = await env.DB.prepare("SELECT * FROM dashboard_tenant WHERE account_id = ?").bind(accountId).first();
      if (tenant) return tenant;
    }
  }
  throw new ApiError("DASHBOARD_TENANT_CREATE_FAILED", "无法创建云端后台租户。", 503);
}

async function assertDashboardLicense(env, accountId) {
  const license = await env.DB.prepare("SELECT status, perpetual, expires_at, features_json FROM account_license WHERE account_id = ?").bind(accountId).first();
  let features = [];
  try { features = JSON.parse(license?.features_json || "[]"); } catch (_error) {}
  const active = license?.status === "active" && (Number(license.perpetual) === 1 || (license.expires_at && new Date(license.expires_at).getTime() > Date.now()));
  if (!active || !Array.isArray(features) || !features.includes("remoteDashboard")) {
    throw new ApiError("DASHBOARD_LICENSE_REQUIRED", "当前卡密未包含云端只读后台。", 403);
  }
  return license;
}

async function cloudflareApi(env, pathname, init = {}, options = {}) {
  const capability = options.capability === "dns" ? "dns" : "tunnel";
  const apiToken = capability === "dns" ? env.CLOUDFLARE_DNS_API_TOKEN : env.CLOUDFLARE_TUNNEL_API_TOKEN;
  if (!env.CLOUDFLARE_ACCOUNT_ID || (capability === "dns" ? (!env.CLOUDFLARE_ZONE_ID || !apiToken) : !apiToken)) {
    throw new ApiError(capability === "dns" ? "DASHBOARD_DNS_NOT_CONFIGURED" : "DASHBOARD_TUNNEL_NOT_CONFIGURED",
      capability === "dns" ? "云端后台 DNS 自动配置尚未配置。" : "云端后台 Tunnel 自动开通尚未配置。", 503);
  }
  const headers = new Headers(init.headers || {});
  headers.set("authorization", `Bearer ${apiToken}`);
  headers.set("content-type", "application/json");
  const response = await fetch(`https://api.cloudflare.com/client/v4${pathname}`, { ...init, headers, signal: AbortSignal.timeout(10000) });
  const payload = await response.json().catch(() => ({}));
  if (options.allowNotFound === true && response.status === 404) return null;
  if (!response.ok || payload.success !== true) {
    throw new ApiError("DASHBOARD_TUNNEL_PROVISION_FAILED", "无法自动开通公司实时连接。", 503,
      { status: response.status, errors: Array.isArray(payload.errors) ? payload.errors.slice(0, 3) : [] });
  }
  return payload.result;
}

async function provisionTunnel(request, env) {
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const envelope = await parseJson(request, 32 * 1024);
  const signed = await verifyDashboardDeviceRequest(request, env, session, envelope);
  await rateLimit(env, `dashboard-provision:${session.account_id}`, 5, 60 * 60);
  const body = signed.payload;
  const installId = String(body.installId || "").trim();
  if (installId !== signed.device.install_id) throw new ApiError("DASHBOARD_DEVICE_MISMATCH", "主电脑设备标识不匹配。", 403);
  let tenant = await tenantForAccount(env, session.account_id);
  const transferring = Boolean(tenant.desktop_public_key && !constantTimeEqual(tenant.desktop_public_key, signed.device.public_key_jwk));
  let transferId = "", previousDevice = null;
  if (transferring) {
    const prior = (await env.DB.prepare("SELECT id,status,app_version FROM device WHERE account_id=? AND public_key_jwk=?")
      .bind(session.account_id, tenant.desktop_public_key).all()).results || [];
    if (prior.some((row) => row.status === "active")) throw new ApiError("DASHBOARD_PRIMARY_DEVICE_CONFLICT", "旧主电脑仍处于启用状态，请先停用旧设备。", 409);
    if (prior.length !== 1 || !["deactivated", "revoked"].includes(prior[0].status)) throw new ApiError("DASHBOARD_PRIMARY_TRANSFER_REVIEW_REQUIRED", "旧主电脑的身份记录不完整，请先由管理员核对。", 409);
    const version = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:$|[-+])/.exec(String(signed.device.app_version || ""));
    const currentEnough = version && (Number(version[1]) > 0 || Number(version[2]) > 1 || Number(version[2]) === 1 && Number(version[3]) >= 24);
    if (!currentEnough || Number(body.ledgerProtocolVersion) !== 1) throw new ApiError("DASHBOARD_DESKTOP_UPDATE_REQUIRED", "请先更新桌面软件，再转移经营后台主电脑。", 409);
    previousDevice = prior[0]; transferId = crypto.randomUUID();
  }
  let claimResults;
  try {
    const statements = [
      signed.nonceStatement,
      transferring ? env.DB.prepare(`UPDATE dashboard_tenant SET desktop_public_key=?,primary_transfer_id=?,retired_tunnel_id=tunnel_id,
        tunnel_id='',tunnel_service_host='',live_token_hash='',live_token_ciphertext='',last_heartbeat_at=NULL,
        ledger_generation='',ledger_generation_ready=0,synced_revision=0,last_local_revision=0,last_synced_at=NULL,updated_at=?
        WHERE account_id=? AND desktop_public_key=? AND sync_lock=''
          AND NOT EXISTS(SELECT 1 FROM device WHERE account_id=? AND public_key_jwk=? AND status='active')
          AND EXISTS(SELECT 1 FROM device WHERE id=? AND status='active')`)
        .bind(signed.device.public_key_jwk,transferId,nowIso(),session.account_id,tenant.desktop_public_key,
          session.account_id,tenant.desktop_public_key,signed.device.id)
      : env.DB.prepare(`UPDATE dashboard_tenant SET desktop_public_key = ?, updated_at = ?
        WHERE account_id = ? AND (desktop_public_key = '' OR desktop_public_key = ?)`)
        .bind(signed.device.public_key_jwk, nowIso(), session.account_id, signed.device.public_key_jwk)
    ];
    if (transferring) {
      const condition = "account_id=? AND EXISTS(SELECT 1 FROM dashboard_tenant WHERE account_id=? AND primary_transfer_id=?)";
      const params = [session.account_id,session.account_id,transferId];
      statements.push(env.DB.prepare("INSERT OR IGNORE INTO dashboard_retired_tunnel(account_id,tunnel_id,created_at) SELECT account_id,retired_tunnel_id,? FROM dashboard_tenant WHERE account_id=? AND primary_transfer_id=? AND retired_tunnel_id<>''")
        .bind(nowIso(),session.account_id,transferId));
      for (const table of ["dashboard_snapshot","dashboard_sync_event","dashboard_live_probe","dashboard_sales_upload"]) statements.push(env.DB.prepare(`DELETE FROM ${table} WHERE ${condition}`).bind(...params));
      statements.push(env.DB.prepare(`UPDATE dashboard_sales_projection_state SET generation=?,revision=0,manifest_hash='',reference_date='',commit_lock='' WHERE ${condition}`).bind(`host-transfer:${transferId}`,...params));
      statements.push(env.DB.prepare(`INSERT INTO dashboard_access_audit(id,account_id,action,ip,detail_json,created_at,session_id)
        SELECT ?,?,'primary-device-transferred',?,?,?,? WHERE EXISTS(SELECT 1 FROM dashboard_tenant WHERE account_id=? AND primary_transfer_id=?)`)
        .bind(crypto.randomUUID(),session.account_id,maskedIp(requestIp(request)),JSON.stringify({operationId:transferId,fromDeviceId:previousDevice.id,toDeviceId:signed.device.id,appVersion:signed.device.app_version}),nowIso(),session.session_id,session.account_id,transferId));
    }
    claimResults = await env.DB.batch(statements);
  } catch (error) { throw dashboardWriteError(error); }
  tenant = await tenantForAccount(env, session.account_id);
  if (Number(claimResults[1].meta?.changes || 0) !== 1 && !constantTimeEqual(tenant.desktop_public_key, signed.device.public_key_jwk)) {
    throw new ApiError("DASHBOARD_PRIMARY_DEVICE_CONFLICT", "该公司的云端后台已绑定另一台主电脑。", 409);
  }
  const device = signed.device;
  let tunnelId = String(tenant.tunnel_id || "");
  let liveToken = "";
  if (tenant.live_token_ciphertext) {
    try { liveToken = await decryptSecret(env, tenant.live_token_ciphertext); } catch (_error) { liveToken = ""; }
  }
  liveToken ||= String(body.liveToken || "").trim();
  liveToken ||= base64Url(crypto.getRandomValues(new Uint8Array(32)));
  if (!tunnelId) {
    const operationId = crypto.randomUUID();
    const resourceName = `business-manager-${tenant.tenant_slug.slice(0,24)}-${operationId}`;
    const operationNow = nowIso();
    await env.DB.prepare(`INSERT INTO dashboard_tunnel_operation(id,account_id,desktop_public_key,resource_name,status,expires_at,created_at,updated_at)
      VALUES(?,?,?,?,'creating',?,?,?)`).bind(operationId,session.account_id,signed.device.public_key_jwk,resourceName,
        new Date(Date.now()+5*60*1000).toISOString(),operationNow,operationNow).run();
    try {
    const secret = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const created = await cloudflareApi(env, `/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/cfd_tunnel`, {
      method: "POST",
      body: JSON.stringify({ name: resourceName, tunnel_secret: secret, config_src: "cloudflare" })
    });
    tunnelId = String(created?.id || "");
    if (!tunnelId) throw new ApiError("DASHBOARD_TUNNEL_PROVISION_FAILED", "Tunnel 创建结果无效。", 503);
    const recorded = await env.DB.prepare(`UPDATE dashboard_tunnel_operation SET tunnel_id=?,updated_at=?
      WHERE id=? AND status='creating' AND julianday(expires_at)>julianday(?)`).bind(tunnelId,nowIso(),operationId,nowIso()).run();
    if (Number(recorded.meta?.changes || 0)!==1) throw new ApiError("DASHBOARD_TUNNEL_PROVISION_CONFLICT","连接开通任务已过期，请重试。",409);
    try {
      await cloudflareApi(env, `/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`, {
        method: "PUT",
        // Cloudflare requires the final ingress rule to be the catch-all rule.
        // The local dashboard API is intentionally the only origin, so a single
        // catch-all service rule is both valid and stricter than adding a second
        // unreachable `http_status:404` rule after another catch-all rule.
        body: JSON.stringify({ config: { ingress: [
            { service: "http://127.0.0.1:8790" }
          ] } })
        });
    } catch (error) {
      throw error;
    }
    const liveHost = `${tunnelId}.cfargotunnel.com`;
    const now = nowIso();
    const liveCiphertext = await encryptSecret(env, liveToken);
    const liveHash = await hmacSha256(env.PASSWORD_PEPPER || "dashboard", liveToken);
    const committed = await env.DB.batch([
      env.DB.prepare(`UPDATE dashboard_tenant SET tunnel_id = ?, tunnel_service_host = ?, live_token_hash = ?, live_token_ciphertext = ?, status = 'active', updated_at = ?
        WHERE account_id = ? AND tunnel_id = '' AND desktop_public_key=?
          AND EXISTS(SELECT 1 FROM dashboard_tunnel_operation WHERE id=? AND status='creating' AND julianday(expires_at)>julianday(?))`)
        .bind(tunnelId, `https://${liveHost}`, liveHash, liveCiphertext, now, session.account_id, signed.device.public_key_jwk,operationId,now),
      env.DB.prepare(`UPDATE dashboard_tunnel_operation SET status='bound',updated_at=? WHERE id=? AND status='creating'
        AND EXISTS(SELECT 1 FROM dashboard_tenant WHERE account_id=? AND tunnel_id=? AND desktop_public_key=?)`)
        .bind(now,operationId,session.account_id,tunnelId,signed.device.public_key_jwk)
    ]);
    tenant = await tenantForAccount(env, session.account_id);
    if (Number(committed[0].meta?.changes || 0)!==1) throw new ApiError("DASHBOARD_TUNNEL_PROVISION_CONFLICT", "主电脑或实时连接已变化，请重试。", 409);
    } catch (error) {
      try { await env.DB.prepare("UPDATE dashboard_tunnel_operation SET status='cleanup',updated_at=? WHERE id=? AND status='creating'").bind(nowIso(),operationId).run(); } catch { /* persisted creating task expires and is recovered by the cleaner */ }
      throw error;
    }
  }
  tunnelId = String(tenant.tunnel_id || tunnelId);
  const liveHost = `${tunnelId}.cfargotunnel.com`;
  if (tenant.tunnel_service_host !== `https://${liveHost}`) {
    await env.DB.prepare("UPDATE dashboard_tenant SET tunnel_service_host = ?, updated_at = ? WHERE account_id = ? AND desktop_public_key=? AND tunnel_id=?")
      .bind(`https://${liveHost}`, nowIso(), session.account_id,signed.device.public_key_jwk,tunnelId).run();
    tenant = await tenantForAccount(env, session.account_id);
  }
  if (tenant.live_token_hash === "") {
    const liveCiphertext = await encryptSecret(env, liveToken);
    const liveHash = await hmacSha256(env.PASSWORD_PEPPER || "dashboard", liveToken);
    await env.DB.prepare("UPDATE dashboard_tenant SET live_token_hash = ?, live_token_ciphertext = ?, updated_at = ? WHERE account_id = ? AND desktop_public_key=? AND tunnel_id=?")
      .bind(liveHash, liveCiphertext, nowIso(), session.account_id,signed.device.public_key_jwk,tunnelId).run();
  }
  const tunnelToken = await cloudflareApi(env, `/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`, { method: "GET" });
  const finalTenant = await tenantForAccount(env, session.account_id);
  const stillActive = await env.DB.prepare("SELECT id FROM device WHERE id=? AND account_id=? AND status='active'").bind(device.id,session.account_id).first();
  if (!stillActive || finalTenant.desktop_public_key !== signed.device.public_key_jwk || finalTenant.tunnel_id !== tunnelId) throw new ApiError("DASHBOARD_PRIMARY_DEVICE_CONFLICT", "主电脑绑定已改变，请刷新后重试。", 409);
  await cleanupRetiredDashboardTunnels(env, session.account_id);
  await audit(env, request, session.account_id, "tunnel-provisioned", { detail: { tunnelId, liveHost, deviceId: device.id } });
  return json({ ok: true, tenantSlug: tenant.tenant_slug, dashboardUrl: dashboardUrl(env, tenant),
    tunnelId, liveHost, liveToken, tunnelToken: String(tunnelToken || "") });
}

export async function cleanupRetiredDashboardTunnels(env, accountId = "") {
  await cleanupTunnelOperations(env, accountId);
  const entries = (await env.DB.prepare(`SELECT r.account_id,r.tunnel_id FROM dashboard_retired_tunnel r
    JOIN dashboard_tenant t ON t.account_id=r.account_id
    WHERE (?='' OR r.account_id=?) AND r.tunnel_id<>t.tunnel_id
      AND (r.last_attempt_at IS NULL OR julianday(r.last_attempt_at)<=julianday(?,'-5 minutes'))
    ORDER BY r.created_at LIMIT 20`).bind(accountId,accountId,nowIso()).all()).results || [];
  for (const row of entries) {
    await env.DB.prepare("UPDATE dashboard_retired_tunnel SET last_attempt_at=? WHERE account_id=? AND tunnel_id=?").bind(nowIso(),row.account_id,row.tunnel_id).run();
    try {
      await cloudflareApi(env, `/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/cfd_tunnel/${encodeURIComponent(row.tunnel_id)}`, { method: "DELETE" }, { allowNotFound: true });
      await env.DB.batch([
        env.DB.prepare("DELETE FROM dashboard_retired_tunnel WHERE account_id=? AND tunnel_id=?").bind(row.account_id,row.tunnel_id),
        env.DB.prepare("UPDATE dashboard_tenant SET retired_tunnel_id='' WHERE account_id=? AND retired_tunnel_id=?").bind(row.account_id,row.tunnel_id)
      ]);
    } catch { /* The durable queue remains for the next scheduled attempt. */ }
  }
}

async function cleanupTunnelOperations(env, accountId) {
  const tasks = (await env.DB.prepare(`SELECT * FROM dashboard_tunnel_operation WHERE (?='' OR account_id=?)
    AND (status='cleanup' OR (status='creating' AND julianday(expires_at)<=julianday(?))) ORDER BY updated_at LIMIT 20`)
    .bind(accountId,accountId,nowIso()).all()).results || [];
  for (const task of tasks) {
    try {
      const claimed = await env.DB.prepare(`UPDATE dashboard_tunnel_operation SET status='cleanup',updated_at=? WHERE id=?
        AND (status='cleanup' OR (status='creating' AND julianday(expires_at)<=julianday(?)))`).bind(nowIso(),task.id,nowIso()).run();
      if (Number(claimed.meta?.changes || 0)!==1) continue;
      let id = task.tunnel_id;
      if (!id) {
        const candidates = await cloudflareApi(env, `/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/cfd_tunnel?name=${encodeURIComponent(task.resource_name)}&is_deleted=false`, { method:"GET" });
        const found = Array.isArray(candidates) ? candidates.filter(row=>row.name===task.resource_name && !row.deleted_at) : [];
        if (found.length!==1) continue; // unknown outcome stays durable; never guess another resource
        id = found[0].id;
      }
      const bound = await env.DB.prepare("SELECT account_id FROM dashboard_tenant WHERE tunnel_id=? LIMIT 1").bind(id).first();
      if (bound) continue;
      await cloudflareApi(env, `/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/cfd_tunnel/${encodeURIComponent(id)}`, { method:"DELETE" }, { allowNotFound:true });
      await env.DB.prepare("DELETE FROM dashboard_tunnel_operation WHERE id=? AND status='cleanup'").bind(task.id).run();
    } catch { /* retry the durable task on the next cleanup pass */ }
  }
}

async function audit(env, request, accountId, action, values = {}) {
  await env.DB.prepare(`INSERT OR IGNORE INTO dashboard_access_audit
    (id, account_id, action, module, source, device_label, ip, detail_json, created_at, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), accountId, action, values.module || null, values.source || null,
      String(values.deviceLabel || browserLabel(request.headers.get("user-agent")) || "浏览器").slice(0, 120), maskedIp(requestIp(request)), JSON.stringify(values.detail || {}), nowIso(), values.sessionId || null).run();
}

function browserLabel(userAgent) {
  const value = String(userAgent || "");
  const browser = /Edg\//.test(value) ? "Edge" : /CriOS\//.test(value) ? "Chrome" : /Chrome\//.test(value) ? "Chrome" : /Safari\//.test(value) ? "Safari" : /Firefox\//.test(value) ? "Firefox" : "浏览器";
  const platform = /iPhone|iPad/.test(value) ? "iOS" : /Android/.test(value) ? "Android" : /Windows/.test(value) ? "Windows" : /Macintosh/.test(value) ? "macOS" : "";
  return platform ? `${browser} · ${platform}` : browser;
}

function maskedIp(value) {
  const ip = String(value || "").trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return `${ip.split(".").slice(0, 3).join(".")}.0/24`;
  if (ip.includes(":")) return `${ip.split(":").filter(Boolean).slice(0, 3).join(":")}::/48`;
  return "";
}

async function bootstrap(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  await rateLimit(env, `dashboard-bootstrap:${session.account_id}:${requestIp(request)}`, 60, 60);
  const tenant = await tenantForAccount(env, session.account_id);
  assertTenantHost(request, env, tenant);
  const mfa = await mfaState(env, session);
  const companyRow = await env.DB.prepare(`SELECT payload_json AS payloadJson FROM dashboard_snapshot
    WHERE account_id = ? AND module = 'dashboardBootstrap'`).bind(session.account_id).first();
  let companyName = "",moneyFormat=1,currencyCode='NGN';
  try { const source=JSON.parse(companyRow?.payloadJson || "{}");companyName = String(source.companyName || "").slice(0, 120);moneyFormat=Number(source.amountFormatVersion||1);currencyCode=source.currencyCode||'NGN'; } catch (_error) {}
  await audit(env, request, session.account_id, "session-access", { sessionId: session.session_id });
  return json({ ok: true, account: { id: session.account_id, username: session.username, companyName,amountFormatVersion:moneyFormat,currencyCode,supportedCurrencies }, tenant: {
    slug: tenant.tenant_slug,
    status: tenant.status,
    tunnelId: tenant.tunnel_id || "",
    tunnelOnline: tenantStatus(tenant).tunnelOnline,
    lastLocalRevision: Number(tenant.last_local_revision || 0),
    syncedRevision: Number(tenant.synced_revision || 0),
    lastSyncedAt: tenant.last_synced_at || null
  }, mfa, modules: [...MODULES] });
}

async function status(request, env) {
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const tenant = await tenantForAccount(env, session.account_id);
  // The desktop synchronizer calls this metadata endpoint directly on the API
  // host. Browser requests arrive through the Dashboard Worker and include
  // `x-dashboard-host`, in which case retain the strict tenant-host check.
  if (request.headers.get("x-dashboard-host")) assertTenantHost(request, env, tenant);
  const snapshots = await env.DB.prepare(`SELECT module, revision, captured_at AS capturedAt,
      CASE WHEN json_valid(payload_json) THEN
        CASE WHEN json_type(payload_json, '$.queryVersion') = 'integer' THEN json_extract(payload_json, '$.queryVersion') ELSE NULL END
      ELSE NULL END AS queryVersion,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.referenceDate') ELSE NULL END AS referenceDate
    FROM dashboard_snapshot WHERE account_id = ? ORDER BY module`).bind(session.account_id).all();
  const sales = await salesProjectionState(env, session.account_id);
  return json({ ok: true, source: "mirror", tenantSlug: tenant.tenant_slug, mfa: await mfaState(env, session),
    moneyCapabilities: await supportsMoneyV2(env)?{amountFormatVersions:[1,2],amountEncodings:['major-number','decimal'],orderPricingVersions:await supportsOrderPricing(env)?[1,2]:[1]}:{amountFormatVersions:[1],amountEncodings:['major-number'],orderPricingVersions:[1]},
    ledgerGeneration: String(tenant.ledger_generation || ""), ledgerGenerationReady: Number(tenant.ledger_generation_ready ?? 1) === 1,
    salesProjection: sales?.generation ? { generation: sales.generation, revision: sales.revision, referenceDate: sales.reference_date, dailyFrom: sales.daily_from } : null,
    tunnelOnline: tenantStatus(tenant).tunnelOnline,
    lastLocalRevision: Number(tenant.last_local_revision || 0), syncedRevision: Number(tenant.synced_revision || 0), lastSyncedAt: tenant.last_synced_at || null,
    ...dashboardSyncSnapshotStatus(snapshots.results) });
}

async function entry(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const tenant = await tenantForAccount(env, session.account_id);
  return json({ ok: true, tenantSlug: tenant.tenant_slug,
    dashboardUrl: dashboardUrl(env, tenant) });
}

function tenantStatus(tenant, source = "mirror", probe = null) {
  return {
    ledgerGeneration: String(tenant.ledger_generation || ""),
    ledgerGenerationReady: Number(tenant.ledger_generation_ready ?? 1) === 1,
    source,
    checkedAt: nowIso(),
    dataAt: source === "live" ? probe?.data_at || null : tenant.last_synced_at || null,
    liveCheckedAt: probe?.checked_at || null,
    tunnelOnline: Boolean(tenant.last_heartbeat_at && Date.now() - new Date(tenant.last_heartbeat_at).getTime() < 35 * 60 * 1000),
    lastLocalRevision: Number(tenant.last_local_revision || 0),
    syncedRevision: Number(tenant.synced_revision || 0),
    lastSyncedAt: tenant.last_synced_at || null
  };
}

async function moduleEnvelope(request, env, tenant, moduleName) {
  const module = safeModule(moduleName);
  const live = await tryLive(request, env, tenant, module);
  if (live) return live;
  assertLedgerGeneration(await tenantForAccount(env, tenant.account_id), tenant.ledger_generation);
  if (Number(tenant.ledger_generation_ready ?? 1) !== 1) return { ok: false, source: "unavailable", ledgerGeneration: tenant.ledger_generation,
    error: { code: "DASHBOARD_GENERATION_CALIBRATING", message: "账本已恢复，正在校准新一代镜像。" } };
  const sales = await querySalesProjection(env, tenant.account_id, module, new URL(request.url).searchParams);
  if (sales) return sales;
  const row = await env.DB.prepare(`SELECT payload_json AS payloadJson, revision, captured_at AS capturedAt
    FROM dashboard_snapshot WHERE account_id = ? AND module = ?`).bind(tenant.account_id, module).first();
  if (!row) return { ok: false, source: "unavailable", localRevision: Number(tenant.last_local_revision || 0),
    syncedRevision: Number(tenant.synced_revision || 0), lastSyncedAt: tenant.last_synced_at || null,
    stale: true, error: { code: "DASHBOARD_SNAPSHOT_NOT_READY", message: "云端镜像尚未完成首次同步。" } };
  let data = {};
  try { data = JSON.parse(row.payloadJson || "{}"); } catch (_error) {
    return { ok: false, source: "unavailable", localRevision: Number(tenant.last_local_revision || 0),
      syncedRevision: Number(tenant.synced_revision || 0), lastSyncedAt: row.capturedAt, stale: true,
      error: { code: "DASHBOARD_SNAPSHOT_INVALID", message: "云端镜像数据无效。" } };
  }
  data = dashboardSnapshotQuery(module, new URL(request.url).searchParams, data);
  return { ok: true, source: "mirror", localRevision: Number(tenant.last_local_revision || row.revision || 0),
    syncedRevision: Number(row.revision || 0), lastSyncedAt: row.capturedAt, stale: true, data: safeJson(pagedPayload(request, data)) };
}

async function assertDashboardReadContext(env, session, tenant, { password = false } = {}) {
  // One SQL snapshot is the final authorization boundary for all response
  // shapes, including POST batches and unchanged-version responses.
  const current = await env.DB.prepare(`SELECT a.status AS account_status, a.must_change_password,
    (s.revoked_at IS NULL AND julianday(s.access_expires_at)>julianday('now')) AS session_valid,
    l.status AS license_status, l.perpetual, l.expires_at, l.features_json,
    t.account_id AS tenant_account_id, t.tenant_slug, t.status AS tenant_status,
    t.ledger_generation, t.primary_transfer_id,
    f.enabled AS mfa_enabled, m.verified_at AS mfa_verified_at,
    (julianday(p.verified_at)>julianday('now','-10 minutes')) AS password_recent
    FROM cloud_session s JOIN account a ON a.id=s.account_id
    LEFT JOIN account_license l ON l.account_id=s.account_id
    LEFT JOIN dashboard_tenant t ON t.account_id=s.account_id
    LEFT JOIN dashboard_mfa_factor f ON f.account_id=s.account_id
    LEFT JOIN dashboard_mfa_session m ON m.account_id=s.account_id AND m.session_id=s.id
    LEFT JOIN dashboard_password_session p ON p.account_id=s.account_id AND p.session_id=s.id
    WHERE s.id=? AND s.account_id=?`).bind(session.session_id, session.account_id).first();
  if (!current || !current.session_valid || !['pending','active'].includes(current.account_status) || current.must_change_password) {
    throw new ApiError('SESSION_EXPIRED', '账号会话或权限已变化，请重新登录。', 401);
  }
  let features = [];
  try { features = JSON.parse(current.features_json || '[]'); } catch {}
  if (current.license_status !== 'active' || !(Number(current.perpetual) === 1 || Date.parse(current.expires_at) > Date.now())
    || !Array.isArray(features) || !features.includes('remoteDashboard')) throw new ApiError('DASHBOARD_LICENSE_REQUIRED', '当前授权不允许访问经营后台。', 403);
  if (Number(current.mfa_enabled) === 1 && !current.mfa_verified_at) throw new ApiError('DASHBOARD_MFA_REQUIRED', '请完成当前会话的二次验证。', 401);
  if (password && !current.password_recent) throw new ApiError('DASHBOARD_PASSWORD_REAUTH_REQUIRED', '请重新验证密码后导出。', 428);
  if (current.tenant_account_id !== tenant.account_id || current.tenant_slug !== tenant.tenant_slug || current.tenant_status === 'disabled'
    || String(current.ledger_generation || '') !== String(tenant.ledger_generation || '')
    || String(current.primary_transfer_id || '') !== String(tenant.primary_transfer_id || '')) {
    throw new ApiError('DASHBOARD_GENERATION_CHANGED', '账本或主电脑已变化，请重新查询。', 409);
  }
}

async function query(request, env, moduleName) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  await requireMfa(request, env, session);
  const tenant = await tenantForAccount(env, session.account_id);
  assertTenantHost(request, env, tenant);
  const result = await moduleEnvelope(request, env, tenant, moduleName);
  if (result.ok === false) throw new ApiError(result.error.code, result.error.message,
    result.error.code === "DASHBOARD_SNAPSHOT_NOT_READY" ? 404 : 503);
  await assertDashboardReadContext(env, session, tenant);
  return json(result);
}

async function queryBatch(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const mfa = await requireMfa(request, env, session);
  const tenant = await tenantForAccount(env, session.account_id);
  assertTenantHost(request, env, tenant);
  if (request.method === "POST") {
    const result = await queryViewBatch(request, env, tenant, mfa);
    await assertDashboardReadContext(env, session, tenant);
    return result;
  }
  const requested = String(new URL(request.url).searchParams.get("modules") || "").split(",").map((value) => value.trim()).filter(Boolean);
  const modules = [...new Set(requested.map(safeModule))];
  if (!modules.length || modules.length > 10) throw new ApiError("DASHBOARD_MODULE_BATCH_INVALID", "批量查询必须包含 1 到 10 个模块。", 400);
  const entries = await Promise.all(modules.map(async (module) => [module, await moduleEnvelope(request, env, tenant, module)]));
  const values = entries.map(([, value]) => value);
  const sources = new Set(values.map((value) => value.source));
  const source = sources.size === 1 ? values[0].source : "mixed";
  await assertDashboardReadContext(env, session, tenant);
  return json({ ok: true, status: tenantStatus(tenant, source), mfa, modules: Object.fromEntries(entries) });
}

async function queryViewBatch(request, env, tenant, mfa) {
  const body = await parseJson(request, 32 * 1024);
  const specs = body.queries;
  if (!Array.isArray(specs) || !specs.length || specs.length > (body.overview ? 3 : 10)) throw new ApiError("DASHBOARD_MODULE_BATCH_INVALID", "批量查询数量无效。", 400);
  const ids = new Set();
  const filtersAllowed = new Set(["search", "startDate", "endDate", "salesRep", "exactSalesRep", "periodMode", "period", "metric", "color", "status", "categoryIds", "dashboardView", "sortOrder", "arrearsOnly", "rankAnchor", "currencyCode"]);
  const queries = specs.map((spec) => {
    const id = String(spec?.id || spec?.module || "");
    const module = safeModule(spec?.module);
    if (!/^[A-Za-z0-9:_-]{1,100}$/.test(id) || ids.has(id)) throw new ApiError("DASHBOARD_QUERY_ID_INVALID", "批量查询标识无效。", 400);
    ids.add(id);
    const filters = {};
    for (const [key, value] of Object.entries(spec.filters || {})) {
      if (!filtersAllowed.has(key) || typeof value === "object" || String(value).length > (key === "rankAnchor" ? 3100 : 200)) throw new ApiError("DASHBOARD_FILTER_INVALID", "查询条件无效。", 400);
      filters[key] = String(value);
    }
    return { id, module, filters, page: Math.max(1, Math.trunc(Number(spec.page)) || 1), pageSize: Math.min(200, Math.max(1, Math.trunc(Number(spec.pageSize)) || 50)) };
  });
  if (body.overview && (!['day', 'month', 'year'].includes(body.overview.mode)
    || (body.overview.period && !salesPeriodRange(body.overview.mode, body.overview.period)))) throw new ApiError("DASHBOARD_FILTER_INVALID", "经营周期无效。", 400);
  const metadata = await env.DB.prepare("SELECT module, revision, captured_at FROM dashboard_snapshot WHERE account_id = ? ORDER BY module").bind(tenant.account_id).all();
  const sales = await salesProjectionState(env, tenant.account_id);
  const probe = await sharedLiveProbe(request, env, tenant);
  const versionQueries = queries.map((query) => ({ ...query, filters: Object.fromEntries(Object.entries(query.filters).filter(([key]) => key !== "rankAnchor")) }));
  const versionOverview = body.overview ? Object.fromEntries(Object.entries(body.overview).filter(([key]) => key !== "rankAnchor")) : null;
  const versionForProbe = (probeState) => hmacSha256("dashboard-view-v3", JSON.stringify({ accountId:tenant.account_id,queries: versionQueries, overview: versionOverview,
    ledgerGeneration: tenant.ledger_generation || "", ready: tenant.ledger_generation_ready,
    snapshots: metadata.results || [], sales: sales?.generation || "", local: tenant.last_local_revision,
    synced: tenant.synced_revision, online: tenantStatus(tenant).tunnelOnline,
    live: { source: probeState?.source, revision: probeState?.local_revision, host: tenant.tunnel_service_host },
    businessDay: probeState?.reference_date || nowIso().slice(0, 10) }));
  const businessVersion=await versionForProbe(probe);
  const signingKey=String(env.DASHBOARD_PROXY_SECRET || "dashboard-local-version");
  const probeTime=Number(new Date(probe?.checked_at || 0).getTime()) || 0;
  const issueVersion=async(source,dataTime)=>{
    const content=[businessVersion,source,probeTime,dataTime].join(".");
    return `${content}.${await hmacSha256(signingKey,content)}`;
  };
  const knownParts=String(body.knownVersion || "").split(".");
  const known=knownParts.length===5 && knownParts[0]===businessVersion && ["live","mirror","mixed","unavailable"].includes(knownParts[1])
    && /^\d+$/.test(knownParts[2]) && /^\d+$/.test(knownParts[3])
    && constantTimeEqual(knownParts[4],await hmacSha256(signingKey,knownParts.slice(0,4).join(".")))
    ? {source:knownParts[1],probeTime:Number(knownParts[2]),dataTime:Number(knownParts[3])}:null;
  const statusFor=(source,dataTime)=>({...tenantStatus(tenant,source,probe),dataAt:dataTime?new Date(dataTime).toISOString():null});
  if(known && probe?.source!=="unknown" && (known.source===probe?.source || known.probeTime===probeTime)) {
    return json({ok:true,unchanged:true,version:await issueVersion(known.source,known.dataTime),status:statusFor(known.source,known.dataTime),mfa});
  }
  const run = async (query) => {
    const url = new URL(request.url);
    url.search = new URLSearchParams({ ...query.filters, page: String(query.page || 1), pageSize: String(query.pageSize || 50) }).toString();
    const envelope = await moduleEnvelope(new Request(url, { headers: request.headers }), env, tenant, query.module);
    const pageCount = Number(envelope?.data?.pageCount || 1);
    if (envelope.ok && Array.isArray(envelope?.data?.rows) && query.page > pageCount && envelope.data.rows.length === 0) {
      url.searchParams.set("page", String(Math.max(1, pageCount)));
      return moduleEnvelope(new Request(url, { headers: request.headers }), env, tenant, query.module);
    }
    return envelope;
  };
  const entries = await Promise.all(queries.map(async (query) => [query.id, await run(query)]));
  const modules = Object.fromEntries(entries);
  const overviewPeriods = {};
  let anchorDate = "";
  if (body.overview) {
    const currencyFilter=body.overview.currencyCode?{currencyCode:String(body.overview.currencyCode)}:{};
    anchorDate = probe?.reference_date || nowIso().slice(0,10);
    const periods = ["day", "month", "year"].map((mode) => ({ mode, value: anchorDate.slice(0, mode === "day" ? 10 : mode === "month" ? 7 : 4) }));
    const selected = { mode: body.overview.mode, value: body.overview.period || anchorDate.slice(0, body.overview.mode === "day" ? 10 : body.overview.mode === "month" ? 7 : 4) };
    if (!periods.some((period) => period.mode === selected.mode && period.value === selected.value)) periods.push(selected);
    await Promise.all(periods.map(async ({ mode, value }) => {
      const range = salesPeriodRange(mode, value);
      overviewPeriods[`${mode}:${value}`] = await run({ module: "dailySales", filters: { ...currencyFilter,startDate: range.start, endDate: range.end, sortOrder: "desc" }, page: 1, pageSize: 200 });
    }));
    modules.salesRanking = await run({ module: "salesRanking", filters: { ...currencyFilter,periodMode: body.overview.rankingMode === "total" ? "total" : selected.mode,
      period: body.overview.rankingMode === "total" ? "" : selected.value, metric: "quantity", rankAnchor: String(body.overview.rankAnchor || "").slice(0,3100) }, page: Math.max(1, Math.trunc(Number(body.overview.rankingPage)) || 1), pageSize: 50 });
  }
  const sources = new Set(Object.values(modules).map((value) => value.source));
  const source = sources.size === 1 ? [...sources][0] : "mixed";
  const unchanged=Boolean(known && known.source===source);
  const dataTimes=Object.values(modules).map(value=>new Date(value.dataAt || value.data?.generatedAt || value.lastSyncedAt || (source==="mirror"?tenant.last_synced_at:"")).getTime()).filter(Number.isFinite);
  const dataTime=unchanged?known.dataTime:dataTimes.length?Math.min(...dataTimes):0;
  const version=await issueVersion(source,dataTime);
  return json({ok:true,unchanged,version,status:statusFor(source,dataTime),mfa,...(unchanged?{}:{modules,overviewPeriods,anchorDate})});
}

async function exportModule(request, env, moduleName) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  await requireMfa(request, env, session);
  await requireRecentPassword(env, session);
  const initialTenant = await tenantForAccount(env, session.account_id);
  const generation = String(initialTenant.ledger_generation || "");
  const requestedGeneration = request.headers.get("x-dashboard-ledger-generation");
  if (requestedGeneration && requestedGeneration !== generation) throw new ApiError("DASHBOARD_GENERATION_CHANGED", "账本已变化，请刷新后重新导出。", 409);
  const module = safeModule(moduleName);
  const requestedLimit = Math.trunc(Number(new URL(request.url).searchParams.get("limit") || 1000));
  const limit = Math.min(10000, Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : 1000));
  const row = await env.DB.prepare(`SELECT payload_json AS payloadJson, revision, captured_at AS capturedAt
    FROM dashboard_snapshot WHERE account_id = ? AND module = ?`).bind(session.account_id, module).first();
  if (!row) throw new ApiError("DASHBOARD_SNAPSHOT_NOT_READY", "云端镜像尚未完成首次同步。", 404);
  let payload;
  try { payload = JSON.parse(row.payloadJson || "{}"); } catch (_error) { throw new ApiError("DASHBOARD_SNAPSHOT_INVALID", "云端镜像数据无效。", 503); }
  payload = dashboardSnapshotQuery(module, new URL(request.url).searchParams, payload);
  if (payload.source === 'unavailable' || payload.errorCode) throw new ApiError(payload.errorCode || 'DASHBOARD_QUERY_UNAVAILABLE', payload.queryNotice || '当前镜像不支持此查询，请连接主电脑后重试。', 409);
  const rows = Array.isArray(payload.rows) ? payload.rows.slice(0, limit).map((value) => safeJson(value)) : [];
  const reportedTotal = Number(payload.reportedTotal ?? payload.total ?? rows.length);
  if (!Number.isSafeInteger(reportedTotal) || reportedTotal < rows.length) throw new ApiError('DASHBOARD_SNAPSHOT_INVALID', '镜像记录总数无效，未导出文件。', 503);
  const truncated = payload.truncated === true || reportedTotal > rows.length;
  const columns = [...new Set([...(payload.amountFormatVersion===2?['currencyCode','amountFormatVersion']:[]),...rows.flatMap((value) => Object.keys(value || {}))])].slice(0, 40);
  const csv = [columns.map(csvCell).join(","), ...rows.map((value) => columns.map((key) => csvCell(payload.amountFormatVersion===2&&key==='currencyCode'?(value.currencyCode||value.currency||payload.currencyCode||''):
    payload.amountFormatVersion===2&&key==='amountFormatVersion'?2:typeof value?.[key] === "object" ? JSON.stringify(value[key]) : value?.[key])).join(","))].join("\r\n") + "\r\n";
  await assertDashboardReadContext(env, session, initialTenant, { password: true });
  await audit(env, request, session.account_id, "export", { module, source: "mirror", detail: { rows: rows.length, limit } });
  await assertDashboardReadContext(env, session, initialTenant, { password: true });
  return new Response(csv, { status: 200, headers: {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="business-manager-${module}.csv"`,
    "cache-control": "no-store",
    "x-dashboard-ledger-generation": generation,
    "x-dashboard-export-rows": String(rows.length),
    "x-dashboard-export-total": String(reportedTotal),
    "x-dashboard-export-truncated": truncated ? "1" : "0"
  } });
}

async function mfaStatus(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  return json({ ok: true, ...(await mfaState(env, session)) });
}

async function mfaSetup(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  await requireRecentPassword(env, session);
  await rateLimit(env, `dashboard-mfa-setup-account:${session.account_id}`, 6, 60 * 60);
  await rateLimit(env, `dashboard-mfa-setup-ip:${requestIp(request)}`, 20, 60 * 60);
  const existing = await env.DB.prepare("SELECT enabled FROM dashboard_mfa_factor WHERE account_id = ?").bind(session.account_id).first();
  if (Number(existing?.enabled || 0) === 1) throw new ApiError("DASHBOARD_MFA_ALREADY_ENABLED", "二次验证已经启用。", 409);
  const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
  const ciphertext = await encryptSecret(env, secret);
  const now = nowIso();
  const setupId = crypto.randomUUID();
  const result = await env.DB.prepare(`INSERT INTO dashboard_mfa_factor (account_id, secret_ciphertext, enabled, pending_expires_at, setup_id, created_at, updated_at)
    VALUES (?, ?, 0, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET secret_ciphertext = excluded.secret_ciphertext,
      enabled = 0, pending_expires_at = excluded.pending_expires_at, setup_id = excluded.setup_id, updated_at = excluded.updated_at
    WHERE dashboard_mfa_factor.enabled = 0`)
    .bind(session.account_id, ciphertext, addMinutes(now, 10), setupId, now, now).run();
  if (Number(result.meta?.changes || 0) !== 1) throw new ApiError("DASHBOARD_MFA_ALREADY_ENABLED", "二次验证已经启用。", 409);
  return json({ ok: true, secret, setupId, issuer: "BusinessManager", account: session.username,
    otpauth: `otpauth://totp/BusinessManager:${encodeURIComponent(session.username)}?secret=${secret}&issuer=BusinessManager&algorithm=SHA1&digits=6&period=30` });
}

async function mfaVerify(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const body = await parseJson(request, 16 * 1024);
  await rateLimit(env, `dashboard-mfa-verify:${session.account_id}:${requestIp(request)}`, 8, 5 * 60);
  await rateLimit(env, `dashboard-mfa-verify-account:${session.account_id}`, 20, 60 * 60);
  const factor = await env.DB.prepare("SELECT * FROM dashboard_mfa_factor WHERE account_id = ?").bind(session.account_id).first();
  if (!factor) throw new ApiError("DASHBOARD_MFA_NOT_CONFIGURED", "请先初始化二次验证。", 409);
  if (Number(factor.enabled || 0) !== 1 && (!factor.pending_expires_at || new Date(factor.pending_expires_at).getTime() <= Date.now())) {
    throw new ApiError("DASHBOARD_MFA_SETUP_EXPIRED", "二次验证初始化已过期，请重新开始设置。", 409);
  }
  const wasEnabled = Number(factor.enabled || 0) === 1;
  if (!wasEnabled) {
    await requireRecentPassword(env, session);
    if (!body.setupId || !constantTimeEqual(body.setupId, factor.setup_id)) throw new ApiError("DASHBOARD_MFA_SETUP_INVALID", "二次验证初始化已失效，请重新开始设置。", 409);
  }
  let secret;
  try { secret = await decryptSecret(env, factor.secret_ciphertext); } catch (_error) { throw new ApiError("DASHBOARD_MFA_INVALID", "二次验证配置无效。", 503); }
  if (!await verifyTotp(secret, body.code)) throw new ApiError("DASHBOARD_MFA_CODE_INVALID", "二次验证码不正确。", 401);
  const now = nowIso();
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE dashboard_mfa_factor SET enabled = 1, pending_expires_at = NULL, setup_id = NULL, updated_at = ?
      WHERE account_id = ? AND secret_ciphertext = ? AND (enabled = 1 OR (enabled = 0 AND setup_id = ? AND pending_expires_at > ?))`)
      .bind(now, session.account_id, factor.secret_ciphertext, wasEnabled ? null : body.setupId, now),
    env.DB.prepare(`INSERT INTO dashboard_mfa_session (session_id, account_id, verified_at)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM dashboard_mfa_factor WHERE account_id = ? AND enabled = 1 AND secret_ciphertext = ?)
      ON CONFLICT(session_id) DO UPDATE SET verified_at = excluded.verified_at`)
      .bind(session.session_id, session.account_id, now, session.account_id, factor.secret_ciphertext)
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1 || Number(results[1].meta?.changes || 0) !== 1) {
    throw new ApiError("DASHBOARD_MFA_SETUP_INVALID", "二次验证状态已经变化，请重试。", 409);
  }
  await audit(env, request, session.account_id, wasEnabled ? "mfa-verified" : "mfa-enabled");
  return json({ ok: true, verified: true, verifiedAt: now });
}

async function mfaDisable(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  await requireRecentPassword(env, session);
  await rateLimit(env, `dashboard-mfa-disable:${session.account_id}:${requestIp(request)}`, 8, 5 * 60);
  await rateLimit(env, `dashboard-mfa-disable-account:${session.account_id}`, 20, 60 * 60);
  const body = await parseJson(request, 16 * 1024);
  const factor = await env.DB.prepare("SELECT * FROM dashboard_mfa_factor WHERE account_id = ? AND enabled = 1").bind(session.account_id).first();
  if (!factor) throw new ApiError("DASHBOARD_MFA_NOT_ENABLED", "二次验证尚未启用。", 409);
  let secret;
  try { secret = await decryptSecret(env, factor.secret_ciphertext); } catch (_error) { throw new ApiError("DASHBOARD_MFA_INVALID", "二次验证配置无效。", 503); }
  if (!await verifyTotp(secret, body.code)) throw new ApiError("DASHBOARD_MFA_CODE_INVALID", "二次验证码不正确。", 401);
  const now = nowIso();
  const results = await env.DB.batch([
    env.DB.prepare("DELETE FROM dashboard_mfa_factor WHERE account_id = ? AND enabled = 1 AND secret_ciphertext = ?").bind(session.account_id, factor.secret_ciphertext),
    env.DB.prepare("DELETE FROM dashboard_mfa_session WHERE account_id = ?").bind(session.account_id)
  ]);
  if (Number(results[0].meta?.changes || 0) !== 1) throw new ApiError("DASHBOARD_MFA_STATE_CHANGED", "二次验证状态已经变化，请重试。", 409);
  await audit(env, request, session.account_id, "mfa-disabled");
  return json({ ok: true, enabled: false, disabledAt: now });
}

async function securityActivity(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  await requireMfa(request, env, session);
  const requested = Math.trunc(Number(new URL(request.url).searchParams.get("limit") || 20));
  const limit = Math.min(50, Math.max(1, Number.isFinite(requested) ? requested : 20));
  const result = await env.DB.prepare(`SELECT action, module, source, device_label AS deviceLabel,
      detail_json AS detailJson, created_at AS createdAt
    FROM dashboard_access_audit WHERE account_id = ?
      AND action IN ('session-access', 'export', 'password-reauth', 'mfa-enabled', 'mfa-verified',
        'mfa-disabled', 'logout', 'account-recovery', 'tunnel-provisioned')
    ORDER BY created_at DESC LIMIT ?`)
    .bind(session.account_id, limit).all();
  const rows = (result.results || []).map((row) => {
    let detail = {};
    try { detail = safeJson(JSON.parse(row.detailJson || "{}")); } catch (_error) {}
    return { action: row.action, module: row.module || null, source: row.source || null,
      deviceLabel: row.deviceLabel || "浏览器", detail, createdAt: row.createdAt };
  });
  return json({ ok: true, rows });
}

async function passwordReauth(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const response = await dashboardReauth(request, env);
  await audit(env, request, session.account_id, "password-reauth");
  return response;
}

async function logout(request, env) {
  assertDashboardProxy(request, env);
  const session = await accountSession(request, env, { allowPasswordChangeRequired: true });
  const now = nowIso();
  const familyId = String(session.family_id || session.session_id);
  await env.DB.prepare(`UPDATE cloud_session SET revoked_at = ?, updated_at = ?
    WHERE account_id = ? AND family_id = ? AND revoked_at IS NULL`)
    .bind(now, now, session.account_id, familyId).run();
  await audit(env, request, session.account_id, "logout", { sessionId: session.session_id });
  return json({ ok: true, loggedOutAt: now });
}

async function sharedLiveProbe(request, env, tenant) {
  const now = nowIso(), accountId = tenant.account_id;
  const generation = String(tenant.ledger_generation || "");
  await env.DB.prepare("INSERT OR IGNORE INTO dashboard_live_probe(account_id,ledger_generation) SELECT ?,? WHERE EXISTS(SELECT 1 FROM dashboard_tenant WHERE account_id=? AND ledger_generation=?)")
    .bind(accountId, generation, accountId, generation).run();
  const claim = crypto.randomUUID();
  const acquired = await env.DB.prepare(`UPDATE dashboard_live_probe SET claim_id=?,claim_until=?
    WHERE account_id=? AND (claim_until IS NULL OR claim_until <= ?)
      AND (checked_at IS NULL OR checked_at <= ? OR tunnel_host <> ?) AND ledger_generation=?`)
    .bind(claim, new Date(Date.now() + 15000).toISOString(), accountId, now,
      new Date(Date.now() - 60000).toISOString(), String(tenant.tunnel_service_host || ""), generation).run();
  if (Number(acquired.meta?.changes || 0) === 1) {
    try {
    const url = new URL(request.url); url.search = "";
    const live = await tryLive(new Request(url, { headers: request.headers }), env, tenant, "dashboardBootstrap");
    const [previousResult, mirrorResult] = await env.DB.batch([
      env.DB.prepare("SELECT business_time_zone,reference_date FROM dashboard_live_probe WHERE account_id=? AND ledger_generation=?").bind(accountId, generation),
      env.DB.prepare("SELECT payload_json FROM dashboard_snapshot WHERE account_id=? AND module='dashboardBootstrap'").bind(accountId)
    ]);
    const previous = previousResult.results?.[0];
    let mirror = {};
    try { mirror = JSON.parse(mirrorResult.results?.[0]?.payload_json || '{}'); } catch { throw new ApiError('DASHBOARD_SNAPSHOT_INVALID', '公司业务日期镜像无效。', 503); }
    const timeZone = String(live?.data?.businessTimeZone || mirror.businessTimeZone || previous?.business_time_zone || 'Africa/Lagos');
    let referenceDate;
    try { referenceDate = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
    catch { throw new ApiError('DASHBOARD_TIMEZONE_INVALID', '公司业务时区无效，请连接主电脑核对。', 503); }
    referenceDate = live?.data?.referenceDate || mirror.referenceDate || referenceDate;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(referenceDate) || !Number.isFinite(Date.parse(referenceDate + 'T00:00:00Z'))
      || new Date(referenceDate + 'T00:00:00Z').toISOString().slice(0, 10) !== referenceDate) throw new ApiError('DASHBOARD_DATE_INVALID', '公司业务日期镜像无效。', 503);
    await env.DB.prepare(`UPDATE dashboard_live_probe SET source=?,local_revision=?,data_at=?,reference_date=?,business_time_zone=?,checked_at=?,
      tunnel_host=?,claim_id=NULL,claim_until=NULL WHERE account_id=? AND claim_id=? AND ledger_generation=?`)
      .bind(live ? "live" : "mirror", Number(live?.localRevision || 0), live?.dataAt || null,
        referenceDate,timeZone,now,String(tenant.tunnel_service_host || ""),accountId,claim,generation).run();
    } catch (error) {
      await env.DB.prepare(`UPDATE dashboard_live_probe SET claim_id=NULL,claim_until=NULL,checked_at=NULL,reference_date=''
        WHERE account_id=? AND claim_id=? AND ledger_generation=?`).bind(accountId,claim,generation).run();
      throw error;
    }
  }
  const result = await env.DB.prepare("SELECT * FROM dashboard_live_probe WHERE account_id=? AND ledger_generation=?").bind(accountId,generation).first();
  if (!result?.checked_at || !/^\d{4}-\d{2}-\d{2}$/.test(result.reference_date || '')) throw new ApiError('DASHBOARD_PROBE_NOT_READY', '公司业务日期正在核对，请稍后重试。', 503);
  return result;
}

async function tryLive(request, env, tenant, module) {
  const host = String(tenant?.tunnel_service_host || "").trim();
  if (!host || tenant?.status === "disabled") return null;
  let origin;
  try {
    origin = new URL(host.includes("://") ? host : `https://${host}`);
    if (origin.protocol !== "https:") return null;
  } catch (_error) {
    return null;
  }
  const bootstrap = module === "dashboardBootstrap";
  const target = new URL(bootstrap ? "/remote/dashboard/bootstrap" : `/remote/dashboard/query/${encodeURIComponent(module)}`, origin);
  const incoming = new URL(request.url);
  for (const [key, value] of incoming.searchParams) target.searchParams.set(key, value);
  let liveToken = "";
  try { liveToken = tenant.live_token_ciphertext ? await decryptSecret(env, tenant.live_token_ciphertext) : String(env.DASHBOARD_LIVE_TOKEN || ""); } catch (_error) { return null; }
  const headers = { accept: "application/json", "x-dashboard-live-token": liveToken,'x-dashboard-money-format':'2' };
  try {
    const response = await fetch(target, { headers, signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    const payload = await response.json();
    if (!payload || payload.ok !== true || payload.source !== "live") return null;
    if (String(payload.ledgerGeneration || "") !== String(tenant.ledger_generation || "")) return null;
    assertLedgerGeneration(await tenantForAccount(env, tenant.account_id), tenant.ledger_generation);
    // Bootstrap has always been a separate, flat desktop response. Keep that
    // contract compatible instead of advertising it as a list-query module.
    const data = bootstrap ? (Array.isArray(payload.modules?.stats) && Array.isArray(payload.modules?.lists) ? {
      companyName: payload.companyName, modules: payload.modules,
      referenceDate: payload.referenceDate, businessTimeZone: payload.businessTimeZone
    } : null) : payload.data;
    if (!data || typeof data !== "object") return null;
    if (Number(payload.localRevision || 0) < Number(tenant.synced_revision || 0)) return null;
    if (!bootstrap && !liveSupportsDashboardQuery(module, incoming.searchParams, data)) return null;
    return { ok: true, source: "live", ledgerGeneration: String(tenant.ledger_generation || ""), localRevision: Number(payload.localRevision || 0),
      dataAt: payload.dataAt || payload.capturedAt || payload.generatedAt || payload.data?.capturedAt || null,
      checkedAt: nowIso(),
      syncedRevision: Number(tenant.synced_revision || 0), lastSyncedAt: tenant.last_synced_at || null,
      stale: false, data: safeJson(data) };
  } catch (_error) {
    return null;
  }
}

async function syncBatch(request, env) {
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const envelope = await parseJson(request, 2 * 1024 * 1024);
  const signed = await verifyDashboardDeviceRequest(request, env, session, envelope, { requirePrimary: true });
  await rateLimit(env, `dashboard-sync:${session.account_id}`, 30, 60);
  const body = signed.payload;
  const generationTenant = await tenantForAccount(env, session.account_id);
  assertLedgerGeneration(generationTenant, body.ledgerGeneration);
  // Fail closed until this worker's mirror queries and browser client support
  // the new decimal contract. Never silently treat minor units as major units.
  const moneyFormat=Number(body.amountFormatVersion || body.salesProjection?.manifest?.amountFormatVersion || 1);
  const pricingVersion=Number(body.orderPricingVersion || 1),pricingSupported=await supportsOrderPricing(env);
  if(![1,2].includes(pricingVersion) || pricingVersion===2 && (moneyFormat!==2 || !pricingSupported)
    || Number(generationTenant.order_pricing_version || 1)>pricingVersion) throw new ApiError('DASHBOARD_PRICING_UPGRADE_REQUIRED','当前定价数据需要兼容本单优惠的云端和客户端，未写入本次同步。',409);
  if(![1,2].includes(moneyFormat)||(moneyFormat===2&&!await supportsMoneyV2(env))) {
    throw new ApiError('DASHBOARD_MONEY_UPGRADE_REQUIRED','云端金额协议需要升级，未写入本次业务数据。',409);
  }
  if(!body.salesProjection)for(const event of (Array.isArray(body.events)?body.events:[]))for(const [moduleName,snapshot] of Object.entries(event?.snapshots||{})){
    if(moduleName==='dashboardBootstrap' && Number(snapshot.orderPricingVersion || 1)!==pricingVersion) throw new ApiError('DASHBOARD_PRICING_CONTRACT_INVALID','同步批次的定价版本与账本不一致。',400);
    if(Number(snapshot?.amountFormatVersion||1)!==moneyFormat)throw new ApiError('DASHBOARD_MONEY_CONTRACT_INVALID','同步批次不能混用金额格式。',400);
    if(moneyFormat===2)validateMoneySnapshot(snapshot,moduleName);
  }
  if (body.salesProjection) {
    try { return json(await syncSalesProjection(env, session.account_id, body.salesProjection, signed.nonceStatement, String(body.ledgerGeneration || ""),moneyFormat,pricingVersion)); }
    catch (error) { throw dashboardWriteError(error); }
  }
  const events = Array.isArray(body.events) ? body.events : [];
  const fullCalibration = body.fullCalibration === true;
  if (!events.length || events.length > 20) throw new ApiError("DASHBOARD_SYNC_BATCH_INVALID", "同步批次必须包含 1 到 20 个事件。", 400);
  if (fullCalibration && events.length !== 1) throw new ApiError("DASHBOARD_SYNC_CALIBRATION_INVALID", "全量校准必须使用单个事件。", 400);
  const keys = events.map((event) => String(event.idempotencyKey || "").trim()).filter(Boolean);
  if (keys.length !== events.length || new Set(keys).size !== keys.length || keys.some((key) => key.length > 128)) {
    throw new ApiError("DASHBOARD_SYNC_IDEMPOTENCY_INVALID", "同步事件幂等键无效。", 400);
  }
  const tenant = await tenantForAccount(env, session.account_id);
  const currentRevision = Number(tenant.synced_revision || 0);
  const baseRevision = Number(body.baseRevision);
  if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new ApiError("DASHBOARD_SYNC_BASE_INVALID", "同步基础版本无效。", 400);
  const ordered = [...events].sort((a, b) => Number(a.revision || 0) - Number(b.revision || 0));
  for (const event of ordered) {
    const revision = Number(event.revision);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new ApiError("DASHBOARD_REVISION_INVALID", "同步版本无效。", 400);
  }
  const finalSnapshots = ordered[ordered.length - 1]?.snapshots;
  const suppliedModules = new Set(finalSnapshots && typeof finalSnapshots === "object" && !Array.isArray(finalSnapshots)
    ? Object.keys(finalSnapshots) : []);
  const missingModules = [...MODULES].filter((module) => !suppliedModules.has(module));
  if (missingModules.length) throw new ApiError("DASHBOARD_SYNC_PROJECTION_INCOMPLETE", "同步投影缺少必要模块，不能推进镜像版本。", 409,
    { missingModules: missingModules.slice(0, 25) });
  if (!fullCalibration) {
    const placeholders = keys.map(() => "?").join(",");
    const existing = await env.DB.prepare(`SELECT idempotency_key AS idempotencyKey, revision FROM dashboard_sync_event
      WHERE account_id = ? AND idempotency_key IN (${placeholders})`).bind(session.account_id, ...keys).all();
    const rows = existing.results || [];
    if (rows.length) {
      const expected = new Map(events.map((event) => [String(event.idempotencyKey), Number(event.revision)]));
      if (rows.length !== events.length || rows.some((row) => expected.get(row.idempotencyKey) !== Number(row.revision))) {
        throw new ApiError("DASHBOARD_SYNC_IDEMPOTENCY_CONFLICT", "同步幂等键与历史事件冲突。", 409);
      }
      try { await signed.nonceStatement.run(); } catch (error) { throw dashboardWriteError(error); }
      return json({ ok: true, accepted: 0, lastLocalRevision: Number(tenant.last_local_revision || 0),
        syncedRevision: currentRevision, lastSyncedAt: tenant.last_synced_at || null, duplicate: true });
    }
  }
  if (baseRevision !== currentRevision) {
    throw new ApiError("DASHBOARD_SYNC_GAP", "云端镜像版本与本机同步基础不一致，请执行完整校准。", 409,
      { expectedBaseRevision: currentRevision, receivedBaseRevision: baseRevision });
  }
  let expectedRevision = currentRevision;
  if (fullCalibration) {
    if (Number(ordered[0].revision) < currentRevision) throw new ApiError("DASHBOARD_SYNC_STALE", "全量校准版本不能早于云端镜像。", 409,
      { currentRevision, receivedRevision: Number(ordered[0].revision) });
    expectedRevision = Number(ordered[0].revision);
  } else {
    for (const event of ordered) {
      expectedRevision += 1;
      if (Number(event.revision) !== expectedRevision) throw new ApiError("DASHBOARD_SYNC_GAP", "同步版本存在缺口，请执行完整校准。", 409,
        { expectedRevision, receivedRevision: Number(event.revision) });
    }
  }
  const maxRevision = expectedRevision;
  const capturedAt = nowIso();
  const batchId = crypto.randomUUID();
  const statements = [
    signed.nonceStatement,
    env.DB.prepare(`UPDATE dashboard_tenant SET sync_lock = ?, synced_revision = ?,
      last_local_revision = CASE WHEN last_local_revision < ? THEN ? ELSE last_local_revision END,
      status = 'active', last_synced_at = ?, updated_at = ?, ledger_generation_ready=1 ${pricingSupported?', order_pricing_version='+pricingVersion:''}
      WHERE account_id = ? AND synced_revision = ? AND sync_lock = '' AND ledger_generation=? ${pricingSupported?'AND order_pricing_version<='+pricingVersion:''}`)
      .bind(batchId, maxRevision, maxRevision, maxRevision, capturedAt, capturedAt, session.account_id, currentRevision, String(body.ledgerGeneration || ""))
  ];
  for (const event of ordered) {
    const revision = Number(event.revision || 0);
    const snapshots = event.snapshots && typeof event.snapshots === "object" ? event.snapshots : {};
    if (!fullCalibration) {
      statements.push(env.DB.prepare(`INSERT INTO dashboard_sync_event
        (account_id, idempotency_key, revision, event_type, created_at)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (
          SELECT 1 FROM dashboard_tenant WHERE account_id = ? AND sync_lock = ?
        )`).bind(session.account_id, String(event.idempotencyKey), revision,
        String(event.eventType || "").slice(0, 80), capturedAt, session.account_id, batchId));
    }
    for (const [moduleName, payload] of Object.entries(snapshots)) {
      const module = safeModule(moduleName);
      statements.push(env.DB.prepare(`INSERT INTO dashboard_snapshot
        (account_id, module, payload_json, revision, captured_at, retained_until)
        SELECT ?, ?, ?, ?, ?, datetime(?, '+24 months') WHERE EXISTS (
          SELECT 1 FROM dashboard_tenant WHERE account_id = ? AND sync_lock = ?
        )
        ON CONFLICT(account_id, module) DO UPDATE SET
          payload_json = excluded.payload_json, revision = excluded.revision,
          captured_at = excluded.captured_at, retained_until = excluded.retained_until
        WHERE excluded.revision >= dashboard_snapshot.revision`)
        .bind(session.account_id, module, JSON.stringify(safeJson(payload)), revision, capturedAt, capturedAt, session.account_id, batchId));
    }
  }
  statements.push(env.DB.prepare("UPDATE dashboard_tenant SET sync_lock = '' WHERE account_id = ? AND sync_lock = ?")
    .bind(session.account_id, batchId));
  let results;
  try { results = await env.DB.batch(statements); } catch (error) { throw dashboardWriteError(error); }
  if (Number(results[1].meta?.changes || 0) !== 1 || Number(results[results.length - 1].meta?.changes || 0) !== 1) {
    throw new ApiError("DASHBOARD_SYNC_GAP", "云端镜像同步状态已经变化，请重新校准。", 409,
      { expectedBaseRevision: currentRevision });
  }
  await audit(env, request, session.account_id, "sync-batch", { detail: { accepted: events.length, maxRevision } }).catch(() => {});
  return json({ ok: true, accepted: events.length, lastLocalRevision: Math.max(Number(tenant.last_local_revision || 0), maxRevision),
    syncedRevision: maxRevision, lastSyncedAt: capturedAt });
}

async function heartbeat(request, env) {
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const envelope = await parseJson(request, 32 * 1024);
  const signed = await verifyDashboardDeviceRequest(request, env, session, envelope, { requirePrimary: true });
  assertLedgerGeneration(await tenantForAccount(env, session.account_id), signed.payload.ledgerGeneration);
  const revision = Number(signed.payload.revision);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new ApiError("DASHBOARD_REVISION_INVALID", "心跳版本无效。", 400);
  const now = nowIso();
  const result = await env.DB.prepare(`UPDATE dashboard_tenant SET status = 'active', last_heartbeat_at = ?,
      last_local_revision = CASE WHEN last_local_revision < ? THEN ? ELSE last_local_revision END,
      last_heartbeat_proof_at = ?, updated_at = ?
    WHERE account_id = ? AND last_heartbeat_proof_at < ? AND ledger_generation=?`)
    .bind(now, revision, revision, signed.proofTimestamp, now, session.account_id, signed.proofTimestamp, String(signed.payload.ledgerGeneration || "")).run();
  if (Number(result.meta?.changes || 0) !== 1) throw new ApiError("DASHBOARD_DEVICE_PROOF_REPLAYED", "主电脑设备签名已经使用。", 409);
  return json({ ok: true, serverTime: now, lastLocalRevision: revision });
}

function assertLedgerGeneration(tenant, value) {
  if (String(tenant.ledger_generation || "") !== String(value || "")) throw new ApiError("DASHBOARD_GENERATION_CHANGED", "账本代次已变化，请先完成校准。", 409);
}

async function registerLedgerGeneration(request, env) {
  const session = await accountSession(request, env);
  await assertDashboardLicense(env, session.account_id);
  const envelope = await parseJson(request, 32 * 1024);
  const signed = await verifyDashboardDeviceRequest(request, env, session, envelope, { requirePrimary: true });
  const generation = String(signed.payload.ledgerGeneration || "");
  const previous = String(signed.payload.previousGeneration || "");
  const revision = Number(signed.payload.revision);
  if (!/^[a-f0-9-]{36}$/i.test(generation) || !Number.isSafeInteger(revision) || revision < 0) throw new ApiError("DASHBOARD_GENERATION_INVALID", "账本代次无效。", 400);
  const tenant = await tenantForAccount(env, session.account_id);
  if (tenant.ledger_generation === generation) {
    try { await signed.nonceStatement.run(); } catch (error) { throw dashboardWriteError(error); }
    return json({ ok: true, ...tenantStatus(tenant) });
  }
  assertLedgerGeneration(tenant, previous);
  const pricingSupported=await supportsOrderPricing(env);
  const operationId = crypto.randomUUID(), now = nowIso();
  const condition = "account_id=? AND EXISTS(SELECT 1 FROM dashboard_tenant t WHERE t.account_id=? AND t.sync_lock=?)";
  const conditions = [session.account_id, session.account_id, operationId];
  const statements = [signed.nonceStatement,
    env.DB.prepare(`UPDATE dashboard_tenant SET ledger_generation=?,ledger_generation_ready=0,synced_revision=0,last_local_revision=?, ${pricingSupported?'order_pricing_version=1,':''}
      last_synced_at=NULL,last_heartbeat_at=NULL,sync_lock=?,updated_at=?
      WHERE account_id=? AND ledger_generation=? AND sync_lock='' AND desktop_public_key=?`)
      .bind(generation, revision, operationId, now, session.account_id, previous, signed.device.public_key_jwk),
    env.DB.prepare(`DELETE FROM dashboard_snapshot WHERE ${condition}`).bind(...conditions),
    env.DB.prepare(`DELETE FROM dashboard_sync_event WHERE ${condition}`).bind(...conditions),
    env.DB.prepare(`DELETE FROM dashboard_live_probe WHERE ${condition}`).bind(...conditions),
    env.DB.prepare(`DELETE FROM dashboard_sales_upload WHERE ${condition}`).bind(...conditions),
    env.DB.prepare(`UPDATE dashboard_sales_projection_state SET generation=?,revision=0,manifest_hash='',reference_date='',commit_lock='' WHERE ${condition}`)
      .bind(`ledger:${generation}`, ...conditions),
    env.DB.prepare("UPDATE dashboard_tenant SET sync_lock='' WHERE account_id=? AND sync_lock=?").bind(session.account_id, operationId)
  ];
  let results;
  try { results = await env.DB.batch(statements); } catch (error) { throw dashboardWriteError(error); }
  if (Number(results[1].meta?.changes || 0) !== 1) throw new ApiError("DASHBOARD_GENERATION_CHANGED", "账本校准上下文已改变，请重试。", 409);
  await audit(env, request, session.account_id, "ledger-generation-changed", { detail: { previousGeneration: previous, ledgerGeneration: generation, revision, operationId } });
  return json({ ok: true, ledgerGeneration: generation, ledgerGenerationReady: false, syncedRevision: 0, snapshots: [] });
}

export async function handleDashboard(request, env, pathname) {
  if (request.method === "POST" && pathname === "/v1/dashboard/generation") return registerLedgerGeneration(request, env);
  if (request.method === "GET" && pathname === "/v1/dashboard/bootstrap") return bootstrap(request, env);
  if (request.method === "GET" && pathname === "/v1/dashboard/entry") return entry(request, env);
  if (request.method === "GET" && pathname === "/v1/dashboard/status") return status(request, env);
  if (request.method === "GET" && pathname === "/v1/dashboard/mfa/status") return mfaStatus(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/mfa/setup") return mfaSetup(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/mfa/verify") return mfaVerify(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/mfa/disable") return mfaDisable(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/security/reauth") return passwordReauth(request, env);
  if (request.method === "GET" && pathname === "/v1/dashboard/security/activity") return securityActivity(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/logout") return logout(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/sync/batch") return syncBatch(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/heartbeat") return heartbeat(request, env);
  if (request.method === "POST" && pathname === "/v1/dashboard/provision") return provisionTunnel(request, env);
  if (["GET", "POST"].includes(request.method) && pathname === "/v1/dashboard/query-batch") return queryBatch(request, env);
  const queryMatch = routeMatch(pathname, "/v1/dashboard/query/:module");
  if (request.method === "GET" && queryMatch) return query(request, env, queryMatch.module);
  const exportMatch = routeMatch(pathname, "/v1/dashboard/export/:module");
  if (request.method === "GET" && exportMatch) return exportModule(request, env, exportMatch.module);
  return null;
}
