const PUBLISH_PATH = "/v1/releases/publish";
const LATEST_PATH = "/v1/releases/latest";
const FILES_PREFIX = "/v1/releases/files/";
const MAX_BODY_BYTES = 64 * 1024;

async function boundedBody(request) {
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

function json(body, status, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers }
  });
}

function releaseToken(request) {
  const token = String(request.headers.get("x-release-token") || "").trim();
  return token;
}

function allowedInternalLatest(url) {
  const entries = [...url.searchParams.entries()];
  return entries.length === 3
    && url.searchParams.get("channel") === "internal"
    && url.searchParams.get("platform") === "win32"
    && url.searchParams.get("arch") === "x64";
}

function internalFileKey(url) {
  if (!url.pathname.startsWith(FILES_PREFIX) || url.search) return "";
  let key;
  try {
    key = decodeURIComponent(url.pathname.slice(FILES_PREFIX.length));
  } catch (_error) {
    return "";
  }
  if (!/^releases\/internal\/v[0-9A-Za-z.+-]+\/[A-Za-z0-9_-]+\/(?:latest\.yml|BusinessManager-Setup-[0-9A-Za-z.+-]+\.exe)$/.test(key)) return "";
  return key;
}

async function proxyRead(request, env, targetUrl) {
  const upstreamRequest = new Request(targetUrl, {
    method: request.method,
    headers: {
      "x-release-token": releaseToken(request),
      "x-release-gateway-read": "1"
    }
  });
  const upstream = await env.PUBLISH_API.fetch(upstreamRequest);
  const responseHeaders = new Headers();
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const token = releaseToken(request);
    if (url.pathname === LATEST_PATH && allowedInternalLatest(url)) {
      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      if (!token) return json({ error: "release_token_required" }, 401);
      return proxyRead(request, env, `https://api.internal${LATEST_PATH}${url.search}`);
    }
    const fileKey = internalFileKey(url);
    if (fileKey) {
      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      if (!token) return json({ error: "release_token_required" }, 401);
      return proxyRead(request, env, `https://api.internal${FILES_PREFIX}${encodeURIComponent(fileKey)}`);
    }
    if (url.pathname !== PUBLISH_PATH || url.search) return json({ error: "not_found" }, 404);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });

    const contentType = String(request.headers.get("content-type") || "").toLowerCase();
    if (!contentType.startsWith("application/json")) return json({ error: "content_type_required" }, 415);

    if (!token) return json({ error: "release_token_required" }, 401);

    const body = await boundedBody(request);
    if (!body) return json({ error: "request_too_large" }, 413);

    const upstreamRequest = new Request(`https://api.internal${PUBLISH_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-release-token": token
      },
      body
    });
    const upstream = await env.PUBLISH_API.fetch(upstreamRequest);
    const responseHeaders = new Headers();
    const upstreamContentType = upstream.headers.get("content-type");
    if (upstreamContentType) responseHeaders.set("content-type", upstreamContentType);
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  }
};

export { FILES_PREFIX, LATEST_PATH, MAX_BODY_BYTES, PUBLISH_PATH };
