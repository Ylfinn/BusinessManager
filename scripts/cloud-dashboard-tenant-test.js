const assert = require("assert");
const fs = require("fs");
const path = require("path");

const migration = fs.readFileSync(path.join(__dirname, "..", "cloud", "worker", "migrations", "0010_dashboard.sql"), "utf8");
const worker = fs.readFileSync(path.join(__dirname, "..", "cloud", "worker", "src", "dashboard.js"), "utf8");
const dashboardWorker = fs.readFileSync(path.join(__dirname, "..", "cloud", "dashboard", "src", "worker.ts"), "utf8");

assert(migration.includes("account_id TEXT PRIMARY KEY") && migration.includes("tenant_slug TEXT NOT NULL UNIQUE"), "One account/one tenant schema is missing.");
assert(migration.includes("PRIMARY KEY (account_id, module)"), "Snapshot module keys must include account_id.");
assert(worker.includes("tenantForAccount") && worker.includes("c-${randomToken(5).toLowerCase()}"), "Random tenant slug generation is missing.");
assert(dashboardWorker.includes("x-dashboard-proxy-secret"), "Dashboard API proxy authentication is missing.");
assert(worker.includes("cfargotunnel.com") && worker.includes("http://127.0.0.1:8790"), "Live Tunnel provisioning must use the generated cfargotunnel endpoint.");
assert(!worker.includes('{ service: "http_status:404" }'), "Tunnel ingress must not place a second catch-all rule after the local service.");
assert(worker.includes('if (request.headers.get("x-dashboard-host")) assertTenantHost(request, env, tenant);'), "Desktop synchronizer status calls must not be rejected by the browser tenant-host check.");
console.log("CLOUD_DASHBOARD_TENANT_TEST_PASS");
