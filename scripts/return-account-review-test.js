const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), Module = require("node:module");
const { spawnSync } = require("node:child_process");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const child = spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, "--native"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit", windowsHide: true });
  process.exit(child.status ?? 1);
}
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-return-review-"));
process.env.BUSINESS_MANAGER_USER_DATA = runRoot; process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load;
Module._load = function (name, parent, main) { return name === "electron" ? { app: { getPath: () => runRoot } } : oldLoad.call(this, name, parent, main); };
const store = require("../src/store"), { checksum } = require("../src/store/business-backup");
const evidence = { native };
function sign(snapshot) {
  for (const module of Object.values(snapshot.modules)) {
    module.counts = Object.fromEntries(Object.entries(module.tables).map(([table, rows]) => [table, rows.length]));
    module.checksum = checksum(module.tables);
  }
  const { checksum: ignored, ...content } = snapshot; snapshot.checksum = checksum(content); return snapshot;
}
(async () => {
  let state = await store.loadState();
  const backup = await store.queryBusinessBackupSnapshot(), customer = state.customers[0], goods = state.goods[0];
  const row = backup.snapshot.modules.business.tables.customer.find(row => row.id === customer.id);
  row.return_balance = 123; row.payload_json = JSON.stringify({ ...JSON.parse(row.payload_json), returnBalance: 123 });
  backup.snapshot.data.customers.find(row => row.id === customer.id).returnBalance = 123;
  sign(backup.snapshot);
  await store.importStateAndAiSnapshot(backup.snapshot.data, backup.snapshot.ai, null, backup.snapshot);
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, salesRep: customer.salesRep, items: [{ goodsId: goods.id, quantity: 1 }] })).order;
  await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { cashAmount: 1000 }, collection: true, method: "现金" });
  state = await store.loadState(); assert.equal(state.customers.find(row => row.id === customer.id).returnBalance, 123, "unresolved original credit is preserved during unrelated cash collection");
  await assert.rejects(store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { returnDeduction: 100 }, collection: true, method: "现金" }), { code: "RETURN_ACCOUNT_REVIEW_REQUIRED" });
  const issueKey = `return-currency:${customer.id}`;
  await assert.rejects(store.mutateHistoryRepairInDatabase("desktop-history-repair-preview", { issueKey }), { code: "FORBIDDEN" });
  const repair = (action, payload) => store.mutateHistoryRepairInDatabase(action, { ...payload, historyRepairAuthorized: true, actor: "admin" });
  const unconfirmed = await repair("desktop-history-repair-preview", { issueKey });
  assert.equal(unconfirmed.canApply, false, "company currency is not assumed for an unlabelled opening balance");
  await assert.rejects(repair("desktop-history-repair-preview", { issueKey, openingCurrencyCode: "ZZZ" }), /币种/);
  const stale = await repair("desktop-history-repair-preview", { issueKey, openingCurrencyCode: "USD" });
  await store.mutateActionInDatabase("desktop-goods-save", { ...goods, stock: 100, actor: "admin" });
  await assert.rejects(repair("desktop-history-repair-confirm", { previewId: stale.previewId, evidenceHash: stale.evidenceHash, confirmAmounts: true }), /变化|预览/);
  const preview = await repair("desktop-history-repair-preview", { issueKey, openingCurrencyCode: "USD" });
  assert.equal(preview.proposal.openingAmount, 123); assert.equal(preview.proposal.currencyCode, "USD");
  await assert.rejects(repair("desktop-history-repair-confirm", { previewId: preview.previewId, evidenceHash: preview.evidenceHash }), /确认/);
  const result = await repair("desktop-history-repair-confirm", { previewId: preview.previewId, evidenceHash: preview.evidenceHash, confirmAmounts: true });
  assert.ok(fs.existsSync(result.backupPath), "administrator confirmation must retain a pre-change SQLite backup");
  const repeated = await repair("desktop-history-repair-confirm", { previewId: preview.previewId, evidenceHash: preview.evidenceHash, confirmAmounts: true });
  assert.equal(repeated.alreadyApplied, true);
  const after = await store.queryBusinessBackupSnapshot();
  const accounts = after.snapshot.modules.business.tables.customer_return_account.filter(row => row.customer_id === customer.id);
  assert.deepEqual(accounts.map(row => [row.currency_code, row.available_balance]), [["USD", 123]]);
  assert.equal(after.snapshot.data.customers.find(row => row.id === customer.id).returnBalance, 0, "current NGN view must not display USD credit as NGN");
  assert.equal(after.snapshot.modules.business.tables.order_payment.find(row => row.order_no === order.orderNo).cash_amount, 1000);
  Object.assign(evidence, { passed: true, amount: 123, currency: "USD", backupPath: result.backupPath, historyUntouched: true });
  console.log("RETURN_ACCOUNT_REVIEW_PASS");
})().catch(error => { evidence.passed = false; evidence.error = error.stack; console.error(error.stack); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify(evidence, null, 2)); console.log(`Evidence: ${runRoot}`);
});
