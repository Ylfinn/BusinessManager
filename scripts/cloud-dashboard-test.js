const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
  dashboardModule,
  dashboardFilters,
  stripDashboardSecrets,
  queryDashboardModule,
  buildDashboardSummary
} = require("../src/cloud-dashboard");
const { createCloudDashboardLiveServer } = require("../src/cloud-dashboard-live-server");

async function verifyDashboardResponseHeaders() {
  const { build } = require("../cloud/worker/node_modules/esbuild");
  const { Miniflare } = require("./miniflare-test-runtime");
  const compiled = await build({ entryPoints: [path.join(__dirname, "../cloud/dashboard/src/worker.ts")], bundle: true, write: false, format: "esm", platform: "browser" });
  const sitePolicy = "default-src 'self'; script-src 'self' 'nonce-ownedSiteNonce'";
  const worker = new Miniflare({
    modules: true, script: compiled.outputFiles[0].text, compatibilityDate: "2026-07-29",
    bindings: { ENVIRONMENT: "production", API_BASE_URL: "https://api.falleaf.cc.cd", DASHBOARD_ROOT_DOMAIN: "falleaf.cc.cd" },
    serviceBindings: {
      ASSETS: async () => new Response('<!doctype html><script type="module" src="/assets/app.js"></script>', { headers: { "content-type": "text/html" } }),
      SITE: async () => new Response('<script nonce="ownedSiteNonce">void 0</script>', { headers: { "content-type": "text/html", "content-security-policy": sitePolicy } }),
      API: async () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } })
    }
  });
  try {
    const first = await worker.dispatchFetch("https://c-test.falleaf.cc.cd/");
    const second = await worker.dispatchFetch("https://c-test.falleaf.cc.cd/");
    const policy = first.headers.get("content-security-policy");
    assert.match(policy, /script-src 'self' 'nonce-[a-f0-9]{32}'/, "Cloudflare detection scripts require a per-response CSP nonce.");
    assert.notEqual(policy, second.headers.get("content-security-policy"), "HTML responses must not reuse a CSP nonce.");
    assert(!policy.split(";").find((part) => part.trim().startsWith("script-src")).includes("unsafe-inline"));
    assert.equal(first.headers.get("cache-control"), "no-store");
    const site = await worker.dispatchFetch("https://www.falleaf.cc.cd/");
    assert.equal(site.headers.get("content-security-policy"), sitePolicy, "Trusted delegated HTML must retain the nonce policy that matches its body.");
    const api = await worker.dispatchFetch("https://api.falleaf.cc.cd/health");
    assert(!api.headers.get("content-security-policy").includes("nonce-"), "JSON responses do not need HTML script nonces.");
    await Promise.all([first.text(), second.text(), site.text(), api.text()]);
  } finally {
    await worker.dispose();
  }
}

async function run() {
  await verifyDashboardResponseHeaders();
  const { dashboardSnapshotQuery, liveSupportsDashboardQuery } = await import("../cloud/worker/src/dashboard-query.js");
  const catalogMirror = { total: 4, rows: [
    { id: 1, name: "STW", displayName: "RAREGEN STW", categoryName: "RAREGEN", categoryId: 10, size: "18", color: "NATURE", stock: 8, price: 12000 },
    { id: 2, name: "STW", displayName: "RAREGEN STW", categoryName: "RAREGEN", categoryId: 10, size: "18", color: "Purple", stock: 3, price: 15000 },
    { id: 3, name: "STW", displayName: "OTHER STW", categoryName: "OTHER", categoryId: 20, size: "20", color: "Purple", stock: 0, price: 18000 },
    { id: 4, name: "长名称商品", displayName: "假发 长名称商品", categoryName: "假发", categoryId: 30, size: "22", color: "黑色", stock: 2, price: 20000 }
  ] };
  const catalog = dashboardSnapshotQuery("goodsManage", new URLSearchParams(), catalogMirror);
  assert.deepEqual(catalog.rows.map((row) => [row.id, row.color, row.stock]), [[1,"NATURE",8],[2,"Purple",3],[3,"Purple",0],[4,"黑色",2]], "Catalog inventory must retain each color/size and its own stock, including zero.");
  assert.deepEqual(dashboardSnapshotQuery("goodsManage", new URLSearchParams("search=Purple&categoryIds=10"), catalogMirror).rows.map((row) => row.id), [2]);
  assert.deepEqual(dashboardSnapshotQuery("goodsManage", new URLSearchParams({ search: "RAREGEN STW" }), catalogMirror).rows.map((row) => row.id), [1,2]);
  assert.equal(liveSupportsDashboardQuery("goodsManage", new URLSearchParams({ search: "RAREGEN STW" }), { queryVersion: 3 }), false, "Legacy live searches cannot claim a complete formatted-name match.");
  assert.equal(liveSupportsDashboardQuery("goodsManage", new URLSearchParams({ search: "STW" }), { queryVersion: 3 }), true, "Supported live name searches should still prefer SQLite.");
  const warningSearch = new URLSearchParams({ search: "review_unique_color" });
  const warningMirror = { rows: [{ name: "预警商品", color: "review_unique_color", size: "18", stock: 1, warn: 5 }] };
  assert.equal(dashboardSnapshotQuery("inventoryWarn", warningSearch, warningMirror).rows.length, 1);
  assert.equal(liveSupportsDashboardQuery("inventoryWarn", warningSearch, { queryVersion: 3, rows: [] }), false, "Legacy name-only warning search must not override valid color/size mirror matches.");
  assert.equal(liveSupportsDashboardQuery("inventoryWarn", new URLSearchParams(), { queryVersion: 3 }), true, "Unfiltered warning lists should continue to prefer SQLite.");
  assert.deepEqual(dashboardSnapshotQuery("goodsManage", new URLSearchParams({ search: "22" }), catalogMirror).rows.map((row) => row.id), [4]);
  const partialCatalog = dashboardSnapshotQuery("goodsManage", new URLSearchParams("search=Purple"), { ...catalogMirror, total: 100, truncated: true });
  assert.equal(partialCatalog.summaryComplete, false);
  assert(partialCatalog.queryNotice.includes("已同步"), "Partial catalog searches must disclose their available range.");
  const dailyMirror = { total: 365, rows: Array.from({ length: 365 }, (_, index) => ({
    date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
    orderCount: 1, quantity: 2, orderAmount: 100, payableAmount: 80, totalReceived: 60
  })) };
  const annual = dashboardSnapshotQuery("dailySales", new URLSearchParams("startDate=2026-01-01&endDate=2026-12-31&sortOrder=desc"), dailyMirror);
  assert.equal(annual.rows[0].date, "2026-12-31", "Mirror date ordering must precede pagination.");
  assert.equal(annual.summary.orderAmount, 36500, "Annual summaries must include sales beyond the first 200 rows.");
  const february = dashboardSnapshotQuery("dailySales", new URLSearchParams("startDate=2026-02-01&endDate=2026-02-28&sortOrder=desc"), dailyMirror);
  assert.equal(february.total, 28);
  assert.equal(february.reportedTotal, 28);
  assert.equal(february.truncated, false, "Filtering complete data must not be mistaken for truncation.");
  assert.equal(february.summary.orderAmount, 2800);
  assert.equal(february.rows[0].date, "2026-02-28");
  const partial = dashboardSnapshotQuery("dailySales", new URLSearchParams("startDate=2026-01-01"), { ...dailyMirror, rows: dailyMirror.rows.slice(0, 50) });
  assert.equal(partial.summaryComplete, false, "An incomplete mirror cannot claim a full-period total.");
  const repFiltered = dashboardSnapshotQuery("dailySales", new URLSearchParams("salesRep=Alice"), dailyMirror);
  assert.equal(repFiltered.source, "unavailable", "A daily aggregate cannot silently ignore a representative filter.");
  assert.equal(repFiltered.rows.length, 0);
  const customerMirror = { rows: [
    { name: "Low", orderCount: 9, orderAmount: 5 },
    { name: "High", orderCount: 2, orderAmount: 100 },
    { name: "Zero", orderCount: 3, totalPurchaseAmount: 0, orderAmount: 999 }
  ] };
  const customers = dashboardSnapshotQuery("customerAccounts", new URLSearchParams("dashboardView=customer"), customerMirror);
  assert.deepEqual(customers.rows.map((row) => row.name), ["High", "Low", "Zero"]);
  assert(customers.queryNotice.includes("缺失金额"));
  assert.equal(customers.rows[0].todayPurchaseAmount, undefined, "Legacy snapshots must not manufacture zero purchase windows.");
  assert.equal(liveSupportsDashboardQuery("dailySales", new URLSearchParams("sortOrder=desc"), {}), false);
  assert.equal(liveSupportsDashboardQuery("dailySales", new URLSearchParams("sortOrder=desc"), { queryVersion: 2 }), true);
  assert.equal(liveSupportsDashboardQuery("inventorySituation", new URLSearchParams(), {}), true);
  assert.equal(dashboardModule("inventory"), "inventorySituation");
  assert.throws(() => dashboardModule("DROP TABLE"), /不支持/);
  assert.deepEqual(dashboardFilters({ search: "abc", __scopeSalesReps: ["secret"], page: 99 }), { search: "abc" });
  assert.deepEqual(dashboardFilters({ sortOrder: "desc", dashboardView: "customer", dashboardDate: "2026-06-18" }), { sortOrder: "desc", dashboardView: "customer", dashboardDate: "2026-06-18" });
  const sanitized = stripDashboardSecrets({ name: "客户", phone: "123", address: "street", password: "x", nested: { token: "x", value: 1 } });
  assert.deepEqual(sanitized, { name: "客户", nested: { value: 1 } });
  const stats = await queryDashboardModule({
    module: "inventorySituation",
    page: 1,
    pageSize: 30,
    queryDatabaseStats: async ({ module }) => ({ module, rows: [{ name: "A", phone: "never" }], total: 1, page: 1, pageSize: 30, pageCount: 1, summary: { stock: 3 } })
  });
  assert.equal(stats.module, "inventorySituation");
  assert.equal(stats.rows[0].phone, undefined);
  let forwardedFilters = null;
  await queryDashboardModule({
    module: "dailySales",
    filters: { startDate: "2026-06-01", endDate: "2026-06-30", sortOrder: "desc" },
    queryDatabaseStats: async ({ filters }) => { forwardedFilters = filters; return { rows: [], total: 0, page: 1, pageSize: 50, pageCount: 1 }; }
  });
  assert.deepEqual(forwardedFilters, { startDate: "2026-06-01", endDate: "2026-06-30", sortOrder: "desc" }, "Dashboard date and ordering filters must reach the SQLite query boundary.");
  const lists = await queryDashboardModule({
    module: "mobileCustomers",
    queryDatabaseList: async ({ actor }) => ({ rows: [{ name: "A", address: "never" }], total: 1, page: 1, pageSize: 50, pageCount: 1, source: "sqlite", actor })
  });
  assert.equal(lists.rows[0].address, undefined);
  const annualFinance = await queryDashboardModule({
    module: "financeAnnualSummary",
    filters: { year: "2026" },
    queryDatabaseList: async ({ module, filters }) => ({ module, filters, rows: [{ year: "2026", closingBalance: 10 }], total: 1, page: 1, pageSize: 50, pageCount: 1 })
  });
  assert.equal(annualFinance.rows[0].closingBalance, 10, "Annual finance summaries must use the list query boundary.");
  assert.equal(annualFinance.queryVersion, 3);
  assert.match(annualFinance.referenceDate, /^\d{4}-\d{2}-\d{2}$/);
  const summary = await buildDashboardSummary({ queryDatabaseStats: async ({ module }) => ({ rows: [], total: 0, summary: { module } }) });
  assert.equal(summary.inventorySituation.summary.module, "inventorySituation");
  const firstLive = createCloudDashboardLiveServer({ token: "test-live-token", port: 0 });
  const firstStatus = await firstLive.start();
  const secondLive = createCloudDashboardLiveServer({ token: "test-live-token", port: firstStatus.port });
  await assert.rejects(secondLive.start(), (error) => error?.code === "EADDRINUSE", "Only one process may own the Dashboard live API port.");
  await firstLive.stop();
  const takeover = await secondLive.start();
  assert.equal(takeover.running, true, "A waiting background agent must be able to take ownership after the prior owner exits.");
  await secondLive.stop();
  let staleQueryCalled = false;
  const staleLive = createCloudDashboardLiveServer({ token: "stale-token", port: 0, isCurrent: () => false,
    queryDatabaseStats: async () => { staleQueryCalled = true; return { rows: [] }; } });
  const staleStatus = await staleLive.start();
  const staleResponse = await fetch(`http://127.0.0.1:${staleStatus.port}/remote/dashboard/query/inventorySituation`,
    { headers: { "x-dashboard-live-token": "stale-token" } });
  assert.equal(staleResponse.status, 409, "A live server whose cloud account fingerprint changed must reject the old Tunnel request.");
  assert.equal(staleQueryCalled, false, "A stale account Tunnel must be rejected before reading SQLite.");
  await staleLive.stop();
  const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  const liveStart = mainSource.indexOf("await cloudDashboardLiveServer.start()");
  const syncStart = mainSource.indexOf("cloudDashboardSync?.start?.()", liveStart);
  assert(liveStart >= 0 && syncStart > liveStart && mainSource.includes('error?.code === "EADDRINUSE"'),
    "Only the process that owns the live API port may start Dashboard sync and Tunnel runtime.");
  console.log("CLOUD_DASHBOARD_TEST_PASS");
}

run().catch((error) => { console.error(error.stack || error); process.exit(1); });
