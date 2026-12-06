const CACHE = "business-manager-dashboard-shell-v12";
const CACHE_PREFIX = "business-manager-dashboard-shell-";
const CORE_PATHS = ["/", "/manifest.webmanifest", "/favicon.svg"];
const NETWORK_TIMEOUT_MS = 8_000;

async function fetchWithTimeout(request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function discoverShellPaths() {
  const response = await fetchWithTimeout(new Request("/", { cache: "reload" }));
  if (!response.ok) throw new Error(`Dashboard shell returned ${response.status}`);
  const html = await response.text();
  const paths = new Set(CORE_PATHS);
  for (const match of html.matchAll(/\b(?:src|href)=["']([^"']+)["']/gi)) {
    const url = new URL(match[1], self.location.origin);
    if (url.origin === self.location.origin && url.pathname.startsWith("/assets/") && !url.search) paths.add(url.pathname);
  }
  return [...paths];
}

async function putWithoutBreaking(cache, request, response) {
  try { await cache.put(request, response); } catch (_error) {}
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const paths = await discoverShellPaths();
    const cache = await caches.open(CACHE);
    await cache.addAll(paths);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/v1/")) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetchWithTimeout(request);
        if (!response.ok) return await cache.match("/") || response;
        await putWithoutBreaking(cache, "/", response.clone());
        return response;
      } catch (_error) {
        return await cache.match("/") || new Response("Offline", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
    })());
    return;
  }

  const shellAsset = !url.search && (url.pathname === "/manifest.webmanifest" || url.pathname === "/favicon.svg" || url.pathname.startsWith("/assets/"));
  if (!shellAsset) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
      const response = await fetchWithTimeout(request);
      if (response.ok) await putWithoutBreaking(cache, request, response.clone());
      return response;
    } catch (_error) {
      return new Response("Offline", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  })());
});
