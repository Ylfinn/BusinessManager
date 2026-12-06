import { ApiError, base64UrlDecode, corsHeaders, errorResponse, json, sellerSession } from "./core.js";
import { handleAuth } from "./auth.js";
import { backupCapabilities, cleanupBackups, handleBackups } from "./backups.js";
import { handleLicenses } from "./licenses.js";
import { handleReleases } from "./releases.js";
import { handleSellerConsole } from "./seller-console.js";
import { handleDashboard, cleanupRetiredDashboardTunnels } from "./dashboard.js";
import { requestRouteTemplate } from "./request-log.js";

function withCors(response, request, env) {
  const next = new Response(response.body, response);
  for (const [name, value] of Object.entries(corsHeaders(request, env))) next.headers.set(name, value);
  next.headers.set("x-frame-options", "DENY");
  next.headers.set("referrer-policy", "no-referrer");
  next.headers.set("content-security-policy", "default-src 'self'; connect-src 'self' https:; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  return next;
}

async function route(request, env) {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/seller") {
    return Response.redirect(`${url.origin}/seller/${url.search}`, 308);
  }
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  if (request.method === "GET" && (pathname === "/seller" || pathname.startsWith("/seller/"))) {
    await sellerSession(request, env);
    if (pathname === "/seller/config.js") {
      const base = String(env.ENVIRONMENT === "development" ? url.origin : (env.PUBLIC_API_BASE_URL || url.origin)).replace(/\/$/, "");
      return new Response(`window.BUSINESS_MANAGER_CLOUD_API = ${JSON.stringify(base)};\n`, {
        headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" }
      });
    }
    const assetPath = pathname === "/seller" || pathname === "/seller/"
      ? "/index.html"
      : `/${pathname.slice("/seller/".length)}`;
    const assetUrl = new URL(assetPath, request.url);
    return env.ADMIN_ASSETS.fetch(new Request(assetUrl, request));
  }
  if (["GET", "HEAD"].includes(request.method) && pathname === "/health") {
    const database = await env.DB.prepare("SELECT 1 AS ok").first();
    const response = json({ ok: Boolean(database?.ok), service: "business-manager-cloud", environment: env.ENVIRONMENT || "unknown" });
    return request.method === "HEAD" ? new Response(null, response) : response;
  }
  if (request.method === "GET" && pathname === "/v1/public/config") {
    return json({
      ok: true,
      apiVersion: 1,
      backupCapabilities: await backupCapabilities(env),
      licenseSigningKeyId: env.LICENSE_SIGNING_KEY_ID,
      licenseSigningPublicJwk: env.LICENSE_SIGNING_PUBLIC_JWK_B64
        ? JSON.parse(new TextDecoder().decode(base64UrlDecode(env.LICENSE_SIGNING_PUBLIC_JWK_B64))) : {},
      backupKeyId: env.BACKUP_KEY_ID,
      backupPublicJwk: env.BACKUP_PUBLIC_JWK_B64
        ? JSON.parse(new TextDecoder().decode(base64UrlDecode(env.BACKUP_PUBLIC_JWK_B64))) : {},
      offlineLeaseDays: Number(env.OFFLINE_LEASE_DAYS || 30),
      defaultCloudQuotaBytes: Number(env.DEFAULT_CLOUD_QUOTA_BYTES || 524288000)
    });
  }
  for (const handler of [handleAuth, handleSellerConsole, handleLicenses, handleBackups, handleReleases, handleDashboard]) {
    const response = await handler(request, env, pathname);
    if (response) return response;
  }
  throw new ApiError("NOT_FOUND", "接口不存在。", 404);
}

export default {
  async fetch(request, env) {
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    try {
      const response = await route(request, env);
      console.log(JSON.stringify({ event: "request", requestId, method: request.method, route: requestRouteTemplate(request), status: response.status, elapsedMs: Date.now() - startedAt }));
      return withCors(response, request, env);
    } catch (error) {
      const response = errorResponse(error, requestId);
      console.log(JSON.stringify({ event: "request-error", requestId, method: request.method, route: requestRouteTemplate(request), status: response.status, code: error?.code || "INTERNAL_ERROR", elapsedMs: Date.now() - startedAt }));
      return withCors(response, request, env);
    }
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(cleanupBackups(env));
    ctx.waitUntil(cleanupRetiredDashboardTunnels(env));
  }
};
