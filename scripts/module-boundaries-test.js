const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { actionMutationScope } = require("../src/store/mutations/action-scope");
const { databaseStatsResult } = require("../src/store/queries/result");

global.window = {};
global.document = { activeElement: null, contains: () => false };

for (const file of [
  "table-system.js",
  "dialog-system.js",
  "navigation.js",
  "order-pages.js",
  "inventory-pages.js",
  "report-pages.js",
  "cloud-pages.js"
]) {
  require(path.join(__dirname, "..", "src", "renderer", file));
}

assert.deepStrictEqual(window.RendererTableSystem.fixedLeadTableColumns(64, [1, 3]), ["64px", "25.000000%", "75.000000%"]);
assert.strictEqual(window.RendererTableSystem.tableRowNumber({ start: 30 }, 2), 33);
assert.strictEqual(window.RendererNavigation.moduleById([{ id: "orders" }], "orders").id, "orders");
assert.deepStrictEqual(
  window.RendererNavigation.allowedModules({
    modules: [{ id: "createOrder" }, { id: "orders", permission: "orderManage" }, { id: "admin", adminOnly: true }],
    currentUser: { id: 1 }, permissions: new Set(["orderManage"]), admin: false
  }).map((item) => item.id),
  ["orders"]
);
assert(window.RendererOrderPages.hasFinancialActivity({ collectionProcessed: true }));
assert(window.RendererOrderPages.isFinancialArrears({ arrearsAmount: 100 }, true));
assert.strictEqual(window.RendererOrderPages.paymentMethodSummary([{ method: "现金" }, { method: "现金" }, { method: "转账" }]), "现金、转账");
assert(window.RendererInventoryPages.isDraft({ status: "草稿" }));
assert.strictEqual(window.RendererInventoryPages.badgeTone("补货入库", "type"), "green");
assert.strictEqual(window.RendererReportPages.rowsTotal(window.RendererReportPages.rowsWithTotal([{ id: 1 }], 9)), 9);
assert.strictEqual(window.RendererCloudPages.bytes(1024), "1.0 KB");
assert.strictEqual(window.RendererCloudPages.featureText({ features: ["backup", "updates"] }), "云备份、在线更新");

const orderScope = actionMutationScope("desktop-order-save", {});
assert(orderScope.arrays.has("orders") && orderScope.arrays.has("auditLog"));
const systemScope = actionMutationScope("desktop-system-record-save", { entity: "devices" });
assert(systemScope.arrays.has("devices") && !systemScope.arrays.has("dictionaries"));

const paged = databaseStatsResult([{ id: 1 }, { id: 2 }, { id: 3 }], { amount: 10 }, { page: 2, pageSize: 2 });
assert.deepStrictEqual(paged.rows.map((row) => row.id), [3]);
assert.strictEqual(paged.total, 3);
assert.strictEqual(paged.summary.total, 3);

const indexHtml = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "index.html"), "utf8");
const appJs = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "app.js"), "utf8");
const storeJs = fs.readFileSync(path.join(__dirname, "..", "src", "store.js"), "utf8");
for (const file of ["table-system.js", "dialog-system.js", "navigation.js", "order-pages.js", "inventory-pages.js", "report-pages.js", "cloud-pages.js"]) {
  assert(indexHtml.includes(`./${file}`), `${file} must load before app.js.`);
}
for (const namespace of ["RendererTableSystem", "RendererDialogSystem", "RendererNavigation", "RendererOrderPages", "RendererInventoryPages", "RendererReportPages", "RendererCloudPages"]) {
  assert(appJs.includes(`window.${namespace}`), `${namespace} must own active renderer behavior.`);
}
assert(storeJs.includes('require("./store/mutations/action-scope")'));
assert(storeJs.includes('require("./store/queries/result")'));
assert(!storeJs.includes("function actionMutationScope(action, payload = {})"));
assert(!storeJs.includes("function databaseStatsResult(rows = [], summary = {}, options = {})"));

delete global.window;
delete global.document;
console.log("MODULE_BOUNDARIES_TEST_PASS");
