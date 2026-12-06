const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const cwd = path.resolve(__dirname, "..");

function read(file) {
  return fs.readFileSync(path.join(cwd, file), "utf8");
}

function json(file) {
  return JSON.parse(read(file));
}

function assert(condition, message, detail = null) {
  if (condition) return;
  const suffix = detail ? ` ${JSON.stringify(detail)}` : "";
  throw new Error(`${message}${suffix}`);
}

function includesAll(text, values) {
  return values.every((value) => text.includes(value));
}

function setBody(source, name) {
  const match = source.match(new RegExp(`const\\s+${name}\\s*=\\s*new\\s+Set\\(\\[([\\s\\S]*?)\\]\\);`));
  return match?.[1] || "";
}

function functionBody(source, name) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^(?:async\\s+)?function\\s+${name}\\b`).test(line));
  if (start < 0) return "";
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^(?:async\s+)?function\s+[\w$]+\b/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function pass(stage, message) {
  return { stage, ok: true, message };
}

function cleanRuntimeProbe() {
  const electronCli = path.join(cwd, "vendor", "test-runner", "node_modules", "electron", "cli.js");
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-architecture-probe-"));
  try {
    const chromeProfile = path.join(probeRoot, "chromium-profile");
    const result = spawnSync(process.execPath, [electronCli, ".", `--user-data-dir=${chromeProfile}`], {
      cwd,
      env: {
        ...process.env,
        BUSINESS_MANAGER_PACKAGE_PROBE: "1",
        BUSINESS_MANAGER_USER_DATA: probeRoot,
        BUSINESS_MANAGER_DISABLE_GPU: "1"
      },
      encoding: "utf8",
      windowsHide: true,
      timeout: 60 * 1000
    });
    const output = String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).at(-1) || "{}";
    let payload = {};
    try {
      payload = JSON.parse(output);
    } catch (_error) {}
    assert(result.status === 0 && payload.ok === true && payload.health?.ok === true, "Stage 1 failed: current Electron source cannot initialize a clean SQLite profile.", {
      status: result.status,
      stdout: String(result.stdout || "").slice(-2000),
      stderr: String(result.stderr || "").slice(-2000),
      payload
    });
    return payload;
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }
}

const pkg = json("package.json");
const storeJs = read("src/store.js");
const mutationScopeJs = read("src/store/mutations/action-scope.js");
const mainJs = read("src/main.js");
const preloadJs = read("src/preload.js");
const appJs = read("src/renderer/app.js");
const mobileServerJs = read("src/mobile-server.js");
const schemaSql = read("database/schema.sql");
const runAllJs = read("scripts/run-all-tests.js");
const packagingPreflightJs = read("scripts/packaging-preflight-test.js");
const portablePackageJs = read("scripts/package-portable.js");

const results = [];
const runtimeProbe = cleanRuntimeProbe();

assert(
  includesAll(storeJs, [
    "function getNativeSqliteModulePath()",
    "vendor\", \"native-sqlite\", \"node_modules\", \"better-sqlite3\"",
    "function openSqliteDatabase(forceSeed = false",
    "function bootstrapFromDb(db)",
    "function hasRelationalAuthority(db)",
    "function readStateFromRelationalDb(db",
    "function databaseEngineStatus()",
    "preferred: \"native\"",
    "active: native ? \"native\" : \"sqljs\""
  ]),
  "Stage 1 failed: SQLite native authority/bootstrap/fallback code is incomplete."
);
results.push(pass(1, `SQLite native authority and clean-profile runtime initialization passed with ${runtimeProbe.engine?.active || "unknown"} SQLite.`));

assert(
  includesAll(schemaSql, [
    "CREATE TABLE IF NOT EXISTS sales_order",
    "CREATE TABLE IF NOT EXISTS sales_order_item",
    "CREATE TABLE IF NOT EXISTS order_payment",
    "CREATE TABLE IF NOT EXISTS customer",
    "return_balance",
    "commission_balance",
    "CREATE TABLE IF NOT EXISTS customer_commission_settlement",
    "CREATE TABLE IF NOT EXISTS business_no_counter",
    "financial_effective",
    "accounting_date",
    "arrears_amount",
    "paid_amount",
    "payable_amount",
    "customer_commission_rate",
    "sales_commission_rate"
  ]) && includesAll(storeJs, [
    "CREATE TABLE IF NOT EXISTS sales_order",
    "CREATE TABLE IF NOT EXISTS order_payment",
    "financial_effective",
    "customer_commission_rate_locked_at",
    "sales_commission_rate_locked_at"
  ]),
  "Stage 2 failed: relational schema is missing required business tables or fixed finance fields."
);
results.push(pass(2, "Core order/payment/customer/business-number schema and finance snapshot fields are fixed in SQLite."));

assert(
  includesAll(mainJs, [
    "ipcMain.handle(\"db:mutate\"",
    "assertMutationRevision(mutation.meta || {})",
    "mutateOrderPaymentInDatabase",
    "mutateDesktopOrderCreateInDatabase",
    "mutateDesktopOrderSaveInDatabase",
    "mutateActionInDatabase(action, trustedPayload)",
    "currentRevision += 1",
    "FULL_STATE_SAVE_ACTIONS = new Set([])"
  ]) && includesAll(appJs, [
    "window.desktopAPI.mutateDatabase",
    "function assertRendererFullStatePersistAction(action)",
    "FULL_STATE_PERSIST_ACTIONS"
  ]) && includesAll(mutationScopeJs, [
    "function actionMutationScope(action, payload = {})"
  ]) && includesAll(storeJs, [
    "require(\"./store/mutations/action-scope\")",
    "function readScopedStateFromRelationalDb(db, scope = null)",
    "function syncScopedRelationalState(db, state, scope = null, summaryImpact = null, highWaterMarks = {})",
    "readScopedStateFromRelationalDb(sqlite.db, scope)",
    "assertMutationDependenciesInTransaction(sqlite.db, action, payload || {})",
    "appendOnlyHistoryHighWaterMarks(sqlite.db)",
    "syncScopedRelationalState("
  ]),
  "Stage 3 failed: database mutation/revision/full-state-save boundaries are incomplete."
);
results.push(pass(3, "Core writes use db:mutate with revision checks, scoped SQL mutation state, and production full-state saves are blocked."));

assert(
  includesAll(storeJs, [
    "function previewBusinessNo",
    "function reserveBusinessNo",
    "INSERT INTO business_no_counter",
    "ON CONFLICT(counter_key) DO UPDATE SET max_no = CASE WHEN excluded.max_no > max_no THEN excluded.max_no ELSE max_no END"
  ]) && includesAll(appJs, [
    "async function previewBusinessNoForModal",
    "保存时自动生成"
  ]) && !preloadJs.includes("reserveBusinessNo"),
  "Stage 4 failed: business number preview/reservation boundaries are incomplete."
);
results.push(pass(4, "Business numbers preview without occupying and reserve only in main-process save flows."));

const dbPagedModules = setBody(appJs, "DB_PAGED_TABLE_MODULES");
const requiredPagedModules = [
  "orderMoney",
  "arrearsOrder",
  "orderManage",
  "returnService",
  "sampleRegister",
  "inventoryMaintain",
  "stockHistory",
  "accountDetails",
  "customerManage",
  "goodsManage",
  "goodsMaintain",
  "goodsPriceHistory",
  "auditLog"
];
assert(
  requiredPagedModules.every((module) => dbPagedModules.includes(`"${module}"`))
    && includesAll(functionBody(appJs, "renderTableAndStats"), ["dbPagedTableEnabled(mod)", "await queryDbPagedRows(mod)", "filteredRows(mod)"])
    && functionBody(appJs, "renderTableAndStats").indexOf("await queryDbPagedRows(mod)") < functionBody(appJs, "renderTableAndStats").indexOf("filteredRows(mod)")
    && includesAll(functionBody(appJs, "queryDbPagedRows"), ["page: pager.page", "pageSize: pager.pageSize"]),
  "Stage 5 failed: large renderer pages are not consistently routed through SQLite paging."
);
results.push(pass(5, "Large desktop pages are routed through SQLite paging before renderer memory filtering can run."));

const dbStatsModules = setBody(appJs, "DB_PAGED_STATS_MODULES");
const requiredStatsModules = [
  "dailySales",
  "customerArrears",
  "customerAccounts",
  "yearPurchaseRanking",
  "commissionStats",
  "salesRepStats",
  "merchandisingStats",
  "salesRanking",
  "inventoryWarn",
  "inventorySituation"
];
assert(
  requiredStatsModules.every((module) => dbStatsModules.includes(`"${module}"`))
    && includesAll(storeJs, [
      "dailySalesStatsPagedFromDb",
      "customerArrearsStatsPagedFromDb",
      "commissionStatsPagedFromDb",
      "salesRepStatsPagedFromDb",
      "merchandisingStatsPagedFromDb",
      "salesRankingStatsPagedFromDb",
      "inventoryWarnStatsPagedFromDb",
      "inventorySituationStatsPagedFromDb",
      "dailySalesItemSummaryPagedFromDb"
    ])
    && includesAll(mainJs, [
      "async function writeDatabaseReportSheet",
      "REPORT_EXPORT_PAGE_SIZE",
      "queryReportExportPage(sheet.query, page, REPORT_EXPORT_PAGE_SIZE, session)"
    ])
    && includesAll(functionBody(appJs, "exportReportDefinitions"), [
      "exportReportWorkbookFromDatabase",
      "reportWorkbookSheet"
    ])
    && functionBody(appJs, "exportReportDefinitions").indexOf("exportReportWorkbookFromDatabase") < functionBody(appJs, "exportReportDefinitions").indexOf("reportWorkbookSheet"),
  "Stage 6 failed: SQL stats aggregation/report streaming boundaries are incomplete."
);
results.push(pass(6, "Finance/statistics pages use SQLite paged aggregation and report export streams paged rows in the main process."));

assert(
  includesAll(mobileServerJs, [
    "queryMobileOrdersPayloadFromDb",
    "queryDatabaseList({ module: \"mobileOrders\"",
    "onQuery(\"list\", options, trustedContext)",
    "queryDatabaseList: queryList"
  ]) && ['mobileCatalogGoods', 'mobileCustomers', 'mobileReturns', 'mobileCommission'].every(module =>
    new RegExp('queryList\\(\\{\\s*module:\\s*["\\\']' + module + '["\\\']').test(mobileServerJs)
  ) && includesAll(storeJs, [
    "module === \"mobileOrders\"",
    "module === \"mobileCustomers\"",
    "module === \"mobileCommission\"",
    "module === \"mobileReturns\"",
    "module === \"mobileCatalogGoods\""
  ]),
  "Stage 7 failed: mobile APIs are not consistently backed by SQLite query services."
);
results.push(pass(7, "Mobile API paths reuse SQLite list/query services while keeping existing routes."));

assert(
  includesAll(storeJs, [
    "journal_mode = WAL",
    "busy_timeout = 5000",
    "foreign_keys = ON",
    "idx_order_financial_arrears",
    "idx_order_pending_collection",
    "idx_payment_customer_time_active",
    "idx_return_source_active",
    "function databaseHealthCheck(options = {})",
    "ANALYZE",
    "VACUUM"
  ]),
  "Stage 8 failed: SQLite pragmas, indexes, or maintenance checks are incomplete."
);
results.push(pass(8, "WAL/busy timeout/foreign keys/indexes and health maintenance hooks are present."));

assert(
  includesAll(mainJs, [
    "ipcMain.handle(\"app:export-data\"",
    "ipcMain.handle(\"app:import-data\"",
    "ipcMain.handle(\"db:health-check\"",
    "ipcMain.handle(\"db:export-health-report\"",
    "exportDatabaseHealthReport"
  ]) && includesAll(appJs, [
    "createDatabaseHealthCard",
    "runDatabaseHealthCheck",
    "rebuildRelationalDatabaseCache",
    "exportDatabaseHealthReport"
  ]),
  "Stage 9 failed: backup/import/health/repair/export-report tooling is incomplete."
);
results.push(pass(9, "Data management exposes backup/import plus database health, rebuild, and support-report export."));

assert(
  includesAll(pkg.scripts || {}, []) !== false
    && String(pkg.scripts?.["package:portable"] || "").includes("scripts/package-portable.js")
    && String(pkg.scripts?.["test:packaging"] || "").includes("packaging-preflight-test.js")
    && includesAll(portablePackageJs, [
      "BusinessManager-Portable",
      "BusinessManager.exe",
      "vendor\", \"native-sqlite\"",
      "customerRequiresNode: false",
      "customerRequiresBuildTools: false",
      "runPortableNativeProbe",
      "payload.health?.ok === true"
    ])
    && includesAll(packagingPreflightJs, [
      "Electron runtime should load vendored better-sqlite3 successfully.",
      "package:portable",
      "test:portable-gui",
      "BUSINESS_MANAGER_PACKAGE_PROBE",
      "checkedDatabaseHealth"
    ])
    && includesAll(mainJs, [
      "async function runPackageProbeIfRequested()",
      "await saveState(currentState)",
      "const health = await checkedDatabaseHealth({}, \"package-probe\")"
    ])
    && (!process.argv.includes("--include-portable") || fs.existsSync(path.join(cwd, "dist", "BusinessManager-Portable", "BusinessManager.exe"))),
  "Stage 10 failed: portable customer package and native SQLite packaging checks are incomplete."
);
results.push(pass(10, process.argv.includes("--include-portable")
  ? "Portable Windows package exists and packaging preflight verifies the vendored native SQLite runtime."
  : "Portable packaging source and preflight checks are configured; artifact verification is reserved for release tests."));

assert(runAllJs.includes("packaging-preflight-test.js"), "test:all should include packaging preflight.");

console.log(JSON.stringify({ ok: true, stages: results }, null, 2));
console.log("DATABASE_ARCHITECTURE_AUDIT_PASS");
