const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), crypto = require("node:crypto"), Module = require("node:module");
const { spawnSync } = require("node:child_process");
const input = process.argv.find(arg => arg.startsWith("--backup="))?.slice(9);
if (!input) throw new Error("Provide --backup=<read-only original full backup path>; this test only imports into a temporary database.");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const child = spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit", windowsHide: true
  });
  process.exit(child.status ?? 1);
}
const bytes = fs.readFileSync(path.resolve(input)), digest = value => crypto.createHash("sha256").update(value).digest("hex");
const beforeHash = digest(bytes), original = JSON.parse(bytes.toString("utf8"));
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-backup-compatibility-"));
process.env.BUSINESS_MANAGER_USER_DATA = runRoot; process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load;
Module._load = function (name, parent, main) { return name === "electron" ? { app: { getPath: () => runRoot } } : oldLoad.call(this, name, parent, main); };
const store = require("../src/store");
const evidence = { native, sourceHash: beforeHash };
const pick = (rows, keys) => rows.map(row => Object.fromEntries(keys.map(key => [key, row[key]]))).sort((a, b) => Number(a.id) - Number(b.id));
(async () => {
  await store.loadState();
  await store.importStateAndAiSnapshot(original.snapshot.data, original.snapshot.ai, null, original.snapshot);
  const restored = (await store.queryBusinessBackupSnapshot()).snapshot.modules;
  const sourceBusiness = original.snapshot.modules.business.tables, targetBusiness = restored.business.tables;
  assert.deepEqual(pick(targetBusiness.sales_order, ["id", "order_no", "order_amount", "payable_amount", "paid_amount", "arrears_amount"]),
    pick(sourceBusiness.sales_order, ["id", "order_no", "order_amount", "payable_amount", "paid_amount", "arrears_amount"]));
  assert.deepEqual(pick(targetBusiness.order_payment, ["id", "order_id", "amount", "cash_amount", "return_deduction", "commission_deduction"]),
    pick(sourceBusiness.order_payment, ["id", "order_id", "amount", "cash_amount", "return_deduction", "commission_deduction"]));
  const ruleKeys = ["id", "rule_id", "version_no", "rule_type", "currency_code", "money_step", "effective_from", "effective_to", "snapshot_json"];
  assert.deepEqual(pick(restored.commission.tables.commission_rule_version, ruleKeys), pick(original.snapshot.modules.commission.tables.commission_rule_version, ruleKeys));
  const assignments = ["id", "scope_type", "customer_id", "group_id", "rule_version_id", "effective_from", "effective_to"];
  assert.deepEqual(pick(restored.commission.tables.commission_rule_assignment, assignments), pick(original.snapshot.modules.commission.tables.commission_rule_assignment, assignments));
  const pending = await store.queryDatabaseList({ module: "orderMoney", page: 1, pageSize: 100 });
  const expectedPending = (original.snapshot.data.orders || []).filter(row => !row.deletedAt && !row.voidedAt
    && !row.collectionProcessed && !row.collectionProcessedAt && !row.paymentRecords?.length && !(Number(row.paidAmount) > 0)).length;
  assert.equal(pending.total, expectedPending);
  assert.equal(digest(fs.readFileSync(path.resolve(input))), beforeHash);
  Object.assign(evidence, { passed: true, orders: targetBusiness.sales_order.length, payments: targetBusiness.order_payment.length, pendingOrders: pending.total,
    ruleVersions: restored.commission.tables.commission_rule_version.length, originalFileUnchanged: true });
  console.log("BACKUP_COMPATIBILITY_PASS " + JSON.stringify(evidence));
})().catch(error => { evidence.passed = false; evidence.error = error.stack; console.error(error.stack); process.exitCode = 1; }).finally(() => {
  assert.equal(digest(fs.readFileSync(path.resolve(input))), beforeHash);
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify(evidence, null, 2)); console.log(`Evidence: ${runRoot}`);
});
