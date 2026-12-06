interface DashboardEnv {
  ASSETS: Fetcher;
  API?: Fetcher;
  SITE?: Fetcher;
  API_BASE_URL: string;
  DASHBOARD_ROOT_DOMAIN: string;
  DASHBOARD_LIVE_TOKEN?: string;
  DASHBOARD_PROXY_SECRET?: string;
  ENVIRONMENT: "development" | "staging" | "production";
}

const SECURITY_HEADERS: Record<string, string> = {
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY"
};

function withSecurity(response: Response, request: Request) {
  const next = new Response(response.body, response);
  Object.entries(SECURITY_HEADERS).forEach(([key, value]) => next.headers.set(key, value));
  const isHtml = (next.headers.get("content-type") || "").includes("text/html");
  if (!next.headers.has("content-security-policy")) {
    // Cloudflare reads this response nonce when adding its detection scripts.
    // Preserve a delegated service's policy so its existing nonces stay valid.
    const nonce = isHtml ? ` 'nonce-${crypto.randomUUID().replace(/-/g, "")}'` : "";
    next.headers.set("content-security-policy", `default-src 'self'; script-src 'self'${nonce}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
  }
  if (isHtml) next.headers.set("cache-control", "no-store");
  if (new URL(request.url).protocol === "https:") next.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  return next;
}

function apiUrl(env: DashboardEnv, request: Request) {
  const configured = String(env.API_BASE_URL || "").replace(/\/$/, "");
  return new URL(new URL(request.url).pathname + new URL(request.url).search, `${configured}/`);
}

function configuredApiHost(env: DashboardEnv) {
  try { return new URL(String(env.API_BASE_URL || "")).hostname.toLowerCase(); } catch (_error) { return ""; }
}

function shouldDelegateApi(env: DashboardEnv, url: URL) {
  const configured = configuredApiHost(env);
  return Boolean(configured && url.hostname.toLowerCase() === configured);
}

function shouldDelegateSite(url: URL) {
  return ["falleaf.cc.cd", "www.falleaf.cc.cd", "staging.falleaf.cc.cd"].includes(url.hostname.toLowerCase());
}

async function proxyApi(request: Request, env: DashboardEnv) {
  const target = apiUrl(env, request);
  const headers = new Headers(request.headers);
  headers.set("x-dashboard-host", new URL(request.url).hostname);
  headers.set("x-dashboard-proxy-secret", String(env.DASHBOARD_PROXY_SECRET || ""));
  const init: RequestInit = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  if (env.API) return env.API.fetch(new Request(target, init));
  return fetch(new Request(target, init));
}

export default {
  async fetch(request: Request, env: DashboardEnv): Promise<Response> {
    const url = new URL(request.url);
    let response: Response;
    if (shouldDelegateApi(env, url) && env.API) {
      // The tenant wildcard route also matches api.falleaf.cc.cd. Delegate
      // that host to the API service so the dashboard route cannot shadow the
      // public API custom domain.
      response = await env.API.fetch(request);
    } else if (shouldDelegateSite(url) && env.SITE) {
      // Preserve the public website's existing hostnames under the wildcard
      // dashboard route.
      response = await env.SITE.fetch(request);
    } else if (url.pathname.startsWith("/v1/")) {
      response = await proxyApi(request, env);
    } else if (request.method === "GET" || request.method === "HEAD") {
      response = await env.ASSETS.fetch(request);
      if (response.status === 404 && !url.pathname.includes(".")) {
        response = await env.ASSETS.fetch(new Request(new URL("/", request.url), request));
      }
    } else {
      response = new Response("Method Not Allowed", { status: 405 });
    }
    return withSecurity(response, request);
  }
};
