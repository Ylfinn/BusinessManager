const ROUTES = [
  "/health", "/v1/public/config", "/v1/restores/v3/download", "/v1/restores/v3/complete", "/v1/restores/v3/renew",
  "/v1/restores/:token/download", "/v1/restores/:token/complete",
  "/v1/backups/begin", "/v1/backups", "/v1/backups/:id/chunks/:index", "/v1/backups/:id/complete",
  "/v1/backups/:id/download", "/v1/seller/backups/:id/restore-package", "/v1/seller/backups/:id/download", "/v1/seller/backups/:id/rewrap",
  "/v1/dashboard/query-batch", "/v1/dashboard/query/:module", "/v1/dashboard/sync/batch"
];
export function requestRouteTemplate(request) {
  let path;
  try { path = new URL(request.url).pathname.replace(/\/+$/, "") || "/"; } catch { return "unmatched"; }
  for (const template of ROUTES) {
    const pattern = template.split("/").map((part) => part.startsWith(":") ? "[^/]+" : part).join("/");
    if (new RegExp(`^${pattern}$`).test(path)) return template;
  }
  // Never persist an arbitrary URL, including malformed/encoded credential paths.
  return "unmatched";
}
