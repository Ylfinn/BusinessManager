const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { spawnSync } = require("node:child_process");
const project = path.resolve(process.env.REMEDIATION_SOURCE_ROOT || path.join(__dirname, ".."));
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = spawnSync(require(path.join(project, "vendor/test-runner/node_modules/electron")), [__filename, "--native"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit" });
  process.exit(result.status ?? 1);
}
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-remediation-db-"));
process.env.BUSINESS_MANAGER_USER_DATA = runRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load;
Module._load = function (request, parent, main) {
  if (request === "electron") return { app: { getPath: () => runRoot } };
  return oldLoad.call(this, request, parent, main);
};
const store = require(path.join(project, "src/store.js"));
async function historicalCurrency(config, value) {
  try { await store.mutateActionInDatabase('desktop-system-record-save', { ...config, entity: 'configs', value }); }
  catch (error) {
    if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(store.getSqliteStorePath(), value);
  }
}
const business = require(path.join(project, "src/ai-business.js"));
const results = [];
async function check(id, name, fn) {
  try { await fn(); results.push({ id, name, passed: true }); }
  catch (error) { results.push({ id, name, passed: false, error: error.stack }); process.exitCode = 1; }
}
async function main() {
  const initial = await store.loadState();
  assert.equal(store.databaseEngineStatus().active, native ? "native" : "sqljs");
  await check("FIN-05", "sales rep rename retains scoped role access", async () => {
    const rep = initial.salesReps[0];
    const role = await store.mutateActionInDatabase("desktop-role-save", { name: "Remediation Scoped Role", code: "remediation_scope", scope: "指定销售代表", dataScopeSalesReps: [rep.name], permissions: ["customerManage", "orderManage"], actor: "admin" });
    const before = await store.queryDatabaseList({ module: "customerManage", filters: { __scopeSalesReps: [rep.name] } });
    await store.mutateActionInDatabase("desktop-sales-rep-save", { ...rep, name: "Renamed Representative", actor: "admin" });
    const next = await store.loadState();
    const updatedRole = next.roles.find((row) => row.id === role.id);
    assert.deepEqual(updatedRole.dataScopeSalesReps, ["Renamed Representative"]);
    const after = await store.queryDatabaseList({ module: "customerManage", filters: { __scopeSalesReps: updatedRole.dataScopeSalesReps } });
    assert.equal(after.total, before.total);
  });
  await check("SURFACE-10", "all paged business and stats queries return a valid last page", async () => {
    for (const module of ["customerManage", "goodsManage", "inventoryMaintain", "sampleRegister", "salesRepManage", "userManage", "roleManage", "configManage", "orderManage", "orderMoney"]) {
      const first = await store.queryDatabaseList({ module, page: 1, pageSize: 1 });
      const last = await store.queryDatabaseList({ module, page: 999999, pageSize: 1 });
      assert.equal(last.page, last.pageCount, module);
      assert.equal(last.total, first.total, module);
      if (first.total) assert.equal(last.rows.length, 1, module);
      await assert.rejects(store.queryDatabaseList({ module, page: 999999, pageSize: 1, pagePolicy: "strict" }), { code: "REPORT_DATA_CHANGED" });
    }
    const result = await store.queryDatabaseStats({ module: "inventoryWarn", page: 999999, pageSize: 1 });
    assert.equal(result.page, result.pageCount);
  });
  await check("SURFACE-12", "management filters remain independent", async () => {
    const reps = await store.queryDatabaseList({ module: "salesRepManage", filters: { salesRep: "Renamed Representative" } });
    assert.equal(reps.total, 1);
    const none = await store.queryDatabaseList({ module: "userManage", filters: { search: "admin", status: "禁用" } });
    assert.equal(none.total, 0);
    const state = await store.loadState();
    const config = state.configs.find((row) => row.type);
    if (config) assert.equal((await store.queryDatabaseList({ module: "configManage", filters: { search: config.code, type: "missing type" } })).total, 0);
    assert.equal((await store.queryDatabaseList({ module: "roleManage", filters: { search: "Remediation Scoped", scope: "全部" } })).total, 0);
  });
  await check("FIN-02", "company currency switch cannot reprice or overcollect old USD order", async () => {
    let state = await store.loadState();
    const config = state.configs.find((row) => row.code === "currency_code");
    await historicalCurrency(config, 'USD');
    const goods = state.goods[0], customer = state.customers[0];
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods, price: 51, originalPrice: 51, stock: 1000, discount: 1 });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, salesRep: customer.salesRep, items: [{ goodsId: goods.id, quantity: 1 }] })).order;
    assert.equal(order.payableAmount, 51);
    await historicalCurrency(config, 'NGN');
    const edited = await store.mutateDesktopOrderSaveInDatabase({ id: order.id, orderNo: order.orderNo, customer: customer.name, salesRep: customer.salesRep, items: order.items, remark: "remark only after currency change" });
    assert.equal(edited.order.payableAmount, 51);
    await assert.rejects(store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { cashAmount: 100 }, collection: true, method: "现金" }), /不能超过/);
    await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { cashAmount: 51 }, collection: true, method: "现金" });
    state = await store.loadState();
    const saved = state.orders.find((row) => row.orderNo === order.orderNo);
    assert.equal(saved.payableAmount, 51); assert.equal(saved.paidAmount, 51); assert.equal(saved.arrearsAmount, 0);
    const tables = (await store.queryBusinessBackupSnapshot()).snapshot.modules.business.tables;
    const sqlOrder = tables.sales_order.find((row) => row.order_no === order.orderNo);
    assert.equal(sqlOrder.order_amount, 51); assert.equal(sqlOrder.payable_amount, 51); assert.equal(sqlOrder.paid_amount, 51);
    assert.equal(tables.sales_order_item.find((row) => row.order_no === order.orderNo).amount, 51);
    assert.equal(tables.order_payment.find((row) => row.order_no === order.orderNo).cash_amount, 51);
  });
  await check("FIN-02", "finance-linked collection uses original order currency", async () => {
    const state = await store.loadState(), config = state.configs.find((row) => row.code === "currency_code"), goods = state.goods[0], customer = state.customers[0];
    await historicalCurrency(config, 'USD');
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods, price: 100, originalPrice: 100, stock: 1000, discount: 1 });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, salesRep: customer.salesRep, items: [{ goodsId: goods.id, quantity: 1 }] })).order;
    await historicalCurrency(config, 'NGN');
    const ngn = (await store.mutateFinanceInDatabase("desktop-finance-account-save", { name: "NGN cash", accountType: "cash", currency: "NGN", openingBalance: 0, openingDate: "2026-01-01" })).account;
    const usd = (await store.mutateFinanceInDatabase("desktop-finance-account-save", { name: "USD cash", accountType: "cash", currency: "USD", openingBalance: 0, openingDate: "2026-01-01" })).account;
    await store.mutateFinanceInDatabase("desktop-finance-link-toggle", { enabled: 1, defaultCurrency: "NGN" });
    const payload = { orderNo: order.orderNo, parts: { cashAmount: 100 }, collection: true, method: "现金" };
    await assert.rejects(store.mutateOrderPaymentInDatabase({ ...payload, paymentTenders: [{ method: "现金", amount: 100, financeAccountId: ngn.id }] }), /原单币种 USD/);
    const paid = await store.mutateOrderPaymentInDatabase({ ...payload, paymentTenders: [{ method: "现金", amount: 100, financeAccountId: usd.id }] });
    assert.equal(paid.paymentRecord.currencyCode, "USD");
    assert.equal(paid.paymentRecord.paymentTenders[0].currency, "USD");
    const tables = (await store.queryBusinessBackupSnapshot()).snapshot.modules.finance.tables;
    assert.equal(tables.finance_transaction.find((row) => row.account_id === usd.id && row.source_type === "order_payment").currency, "USD");
    await store.mutateFinanceInDatabase("desktop-finance-link-toggle", { enabled: 0, defaultCurrency: "NGN" });
  });
  await check("CLOUD-03", "backup restore rotates ledger generation and rejects late outbox acknowledgments", async () => {
    const previous = await store.queryLedgerGeneration();
    assert.match(previous, /^[a-f0-9-]{36}$/i);
    const backup = await store.queryBusinessBackupSnapshot();
    await store.importStateAndAiSnapshot(backup.snapshot.data, backup.snapshot.ai, null, backup.snapshot);
    const next = await store.queryLedgerGeneration();
    assert.notEqual(next, previous);
    assert.equal((await store.loadState()).settings.ledgerGeneration, next, "main-process state must use the restored generation, not settings_json from the backup");
    await assert.rejects(store.dashboardOutboxMarkSent([1], { generation: previous }), { code: "DASHBOARD_GENERATION_CHANGED" });
    assert.equal((await store.queryDatabaseList({ module: "orderManage" })).total, backup.snapshot.modules.business.tables.sales_order.filter((row) => !row.deleted_at).length);
  });
  await check("SURFACE-01", "confirmation revalidates catalog and commits job/draft once", async () => {
    const state = await store.loadState();
    const goods = state.goods.slice(0, 2);
    assert.equal(goods.length, 2);
    const file=path.join(runRoot,'isolated.csv');
    fs.writeFileSync(file, [['商品名称','尺寸','颜色','数量'],...goods.map((good,index)=>[good.name,good.size,good.color,index+3])].map(row=>row.map(value=>JSON.stringify(String(value))).join(',')).join('\n'),'utf8');
    const parsed=await business.parseDocumentFile(file);
    const rows = business.matchDocumentRows(parsed.rows, state.goods, state);
    const actor = { actor: "admin", actorUsername: "admin", actorId: state.users.find((row) => row.username === "admin").id };
    const job = await store.mutateAiStore("document-upsert", { job: { fileName: "isolated.csv", status: "ready", result: { ...parsed, parserVersion: business.DOCUMENT_PARSER_VERSION, rows }, createdBy: `user:${actor.actorId}` } });
    const fingerprint = require("node:crypto").createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    const payload = { ...actor, aiDocument: { id: job.id, fingerprint, choices: rows.map((row, index) => ({ line: row.line, goodsId: goods[index].id })) } };
    const before = (await store.queryDatabaseList({ module: "inventoryMaintain" })).total;
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods[1], status: "禁用", actor: "admin" });
    await assert.rejects(store.mutateActionInDatabase("desktop-inventory-save", payload), { code: "AI_DOCUMENT_CONFIRMATION_REQUIRED" });
    assert.equal((await store.queryDatabaseList({ module: "inventoryMaintain" })).total, before);
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods[1], status: "启用", actor: "admin" });
    const result = await store.mutateActionInDatabase("desktop-inventory-save", payload);
    assert.deepEqual(result.row.items.map((row) => row.goodsId), goods.map((row) => row.id));
    assert.deepEqual(result.row.items.map((row) => row.quantity), [3, 4]);
    const savedJob = (await store.queryAiStore("documents", { actors: [`user:${actor.actorId}`] })).find((row) => row.id === job.id);
    assert.equal(savedJob.status, "draft-created");
    assert.equal(savedJob.result.draftOrderNo, result.orderNo);
    await assert.rejects(store.mutateActionInDatabase("desktop-inventory-save", payload), { code: "AI_DOCUMENT_ALREADY_CONFIRMED" });
    assert.equal((await store.queryDatabaseList({ module: "inventoryMaintain" })).total, before + 1);
  });
}
main().catch((error) => { results.push({ id: "HARNESS", passed: false, error: error.stack }); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ project, native, results }, null, 2));
  for (const result of results) console.log(`${result.passed ? "PASS" : "FAIL"} ${result.id} ${result.name || ""}${result.passed ? "" : "\n" + result.error}`);
  console.log(`Evidence: ${runRoot}`);
});
