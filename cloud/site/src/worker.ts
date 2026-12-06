interface SiteEnv extends SiteWorkerEnv {
  ENVIRONMENT: "development" | "staging" | "production";
}

interface UpstreamRelease {
  version: string;
  notes?: string;
  fileSize?: number;
  publishedAt?: string;
  installerUrl: string;
}

interface UpstreamReleasePayload {
  ok?: boolean;
  available?: boolean;
  release?: UpstreamRelease;
}

export type FetcherFunction = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const RELEASE_PATH = "/v1/releases/latest?channel=stable&platform=win32&arch=x64";
const RELEASE_TIMEOUT_MS = 8000;
const PUBLIC_RELEASE_CACHE = "public, max-age=30, s-maxage=60, stale-while-revalidate=300";
const SECURITY_HEADERS: Record<string, string> = {
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY"
};

function contentSecurityPolicy(nonce?: string) {
  const nonceSource = nonce ? ` 'nonce-${nonce}'` : "";
  return `default-src 'self'; script-src 'self' https://static.cloudflareinsights.com${nonceSource}; style-src 'self'; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests`;
}

function createCspNonce() {
  return crypto.randomUUID().replace(/-/g, "");
}

function json(value: unknown, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl
    }
  });
}

function releaseApiBase(env: SiteEnv) {
  const value = String(env.RELEASE_API_BASE_URL || "").trim().replace(/\/$/, "");
  const url = new URL(value);
  if (env.ENVIRONMENT !== "development" && url.protocol !== "https:") throw new Error("Release API must use HTTPS.");
  return url;
}

function windowsReleaseCodeSigned(env: SiteEnv) {
  const trust = String(env.WINDOWS_RELEASE_TRUST || "").trim();
  if (trust !== "signed" && trust !== "unsigned") throw new Error("Invalid Windows release trust mode.");
  return trust === "signed";
}

function safeInstallerUrl(value: unknown, apiBase: URL) {
  const installer = new URL(String(value || ""));
  if (installer.origin !== apiBase.origin || !installer.pathname.startsWith("/v1/releases/files/")) {
    throw new Error("Unexpected installer URL.");
  }
  if (apiBase.protocol === "https:" && installer.protocol !== "https:") throw new Error("Installer URL must use HTTPS.");
  return installer.toString();
}

function cleanRelease(payload: UpstreamReleasePayload, apiBase: URL) {
  if (payload?.ok !== true || payload.available !== true || !payload.release) return null;
  const release = payload.release;
  const version = String(release.version || "").trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("Invalid release version.");
  const fileSize = Number(release.fileSize || 0);
  const publishedAt = String(release.publishedAt || "").trim();
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) throw new Error("Invalid release size.");
  if (publishedAt && Number.isNaN(new Date(publishedAt).getTime())) throw new Error("Invalid release date.");
  return {
    version,
    fileSize,
    publishedAt,
    notes: String(release.notes || "").trim().slice(0, 4000),
    installerUrl: safeInstallerUrl(release.installerUrl, apiBase)
  };
}

async function upstreamRelease(env: SiteEnv, fetcher: FetcherFunction) {
  const apiBase = releaseApiBase(env);
  const endpoint = new URL(RELEASE_PATH, `${apiBase.toString().replace(/\/$/, "")}/`);
  const response = await fetcher(endpoint, {
    headers: { accept: "application/json", "user-agent": "business-manager-site/1",
      "x-business-manager-upgrade-protocol": "3", "x-business-manager-data-schema": "19" },
    signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
    cf: { cacheEverything: true, cacheTtl: 60 }
  } as RequestInit);
  if (!response.ok) throw new Error(`Release API returned ${response.status}.`);
  const payload = await response.json() as UpstreamReleasePayload;
  if (payload?.ok !== true || typeof payload.available !== "boolean") throw new Error("Invalid release API response.");
  return { payload, release: cleanRelease(payload, apiBase) };
}

function withSecurityHeaders(response: Response, request: Request, env: SiteEnv, nonce?: string) {
  const next = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) next.headers.set(name, value);
  next.headers.set("content-security-policy", contentSecurityPolicy(nonce));
  if (new URL(request.url).protocol === "https:") next.headers.set("strict-transport-security", "max-age=31536000");
  next.headers.set("x-robots-tag", env.ENVIRONMENT === "staging" ? "noindex, nofollow" : "all");
  return next;
}

function canonicalRedirect(request: Request, env: SiteEnv) {
  const url = new URL(request.url);
  const canonical = new URL(env.CANONICAL_ORIGIN);
  const isWww = url.hostname.toLowerCase() === "www.falleaf.cc.cd";
  if (!isWww || canonical.hostname.toLowerCase() === url.hostname.toLowerCase()) return null;
  return Response.redirect(new URL(`${url.pathname}${url.search}`, canonical), 308);
}

async function releaseSummary(env: SiteEnv, fetcher: FetcherFunction) {
  try {
    const result = await upstreamRelease(env, fetcher);
    if (!result.release) {
      return json({ ok: true, available: false, status: "coming-soon" }, 200, PUBLIC_RELEASE_CACHE);
    }
    const { installerUrl: _installerUrl, ...publicRelease } = result.release;
    return json({
      ok: true,
      available: true,
      status: "available",
      release: {
        ...publicRelease,
        downloadUrl: "/download/windows",
        windowsCodeSigned: windowsReleaseCodeSigned(env)
      }
    }, 200, PUBLIC_RELEASE_CACHE);
  } catch (_error) {
    return json({ ok: false, available: false, status: "unavailable", message: "暂时无法获取版本信息，请稍后重试。" }, 503);
  }
}

async function downloadRedirect(request: Request, env: SiteEnv, fetcher: FetcherFunction) {
  try {
    const result = await upstreamRelease(env, fetcher);
    if (!result.release) {
      const target = new URL("/", env.ENVIRONMENT === "development" ? new URL(request.url).origin : env.CANONICAL_ORIGIN);
      target.searchParams.set("download", "coming-soon");
      target.hash = "download";
      return Response.redirect(target, 302);
    }
    return Response.redirect(result.release.installerUrl, 302);
  } catch (_error) {
    const target = new URL("/", env.ENVIRONMENT === "development" ? new URL(request.url).origin : env.CANONICAL_ORIGIN);
    target.searchParams.set("download", "unavailable");
    target.hash = "download";
    return Response.redirect(target, 302);
  }
}

async function assetResponse(request: Request, env: SiteEnv) {
  const response = await env.ASSETS.fetch(request);
  const contentType = String(response.headers.get("content-type") || "");
  let next = response;
  let nonce: string | undefined;
  const analyticsToken = String(env.WEB_ANALYTICS_TOKEN || "").trim();
  if (contentType.includes("text/html")) {
    nonce = createCspNonce();
    const html = await response.text();
    const nonceHtml = html.replace(
      /<script(\s+type=["']application\/ld\+json["'])>/i,
      `<script$1 nonce="${nonce}">`
    );
    const beacon = /^[A-Za-z0-9_-]{8,128}$/.test(analyticsToken)
      ? `<script nonce="${nonce}" defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='${JSON.stringify({ token: analyticsToken })}'></script>`
      : "";
    next = new Response(nonceHtml.replace("</body>", `${beacon}</body>`), response);
  }
  const secured = new Response(next.body, next);
  if (contentType.includes("text/html")) {
    secured.headers.set("cache-control", "public, max-age=0, must-revalidate");
    secured.headers.set("content-type", "text/html; charset=utf-8");
  }
  else if (/\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\./.test(new URL(request.url).pathname)) secured.headers.set("cache-control", "public, max-age=31536000, immutable");
  else secured.headers.set("cache-control", "public, max-age=86400");
  return { response: secured, nonce };
}

export async function handleRequest(request: Request, env: SiteEnv, fetcher: FetcherFunction = fetch) {
  const redirect = canonicalRedirect(request, env);
  if (redirect) return withSecurityHeaders(redirect, request, env);
  const url = new URL(request.url);
  let response: Response;
  let nonce: string | undefined;
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/releases/latest") {
    const summary = await releaseSummary(env, fetcher);
    response = request.method === "HEAD" ? new Response(null, summary) : summary;
  }
  else if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/download/windows") response = await downloadRedirect(request, env, fetcher);
  else {
    const asset = await assetResponse(request, env);
    response = asset.response;
    nonce = asset.nonce;
  }
  return withSecurityHeaders(response, request, env, nonce);
}

export default {
  fetch(request: Request, env: SiteEnv) {
    return handleRequest(request, env);
  }
} satisfies ExportedHandler<SiteEnv>;
