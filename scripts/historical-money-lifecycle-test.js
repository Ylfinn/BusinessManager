const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { spawnSync } = require("node:child_process");
const project = path.resolve(process.env.REMEDIATION_SOURCE_ROOT || path.join(__dirname, ".."));
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = spawnSync(require(path.join(project, "vendor/test-runner/node_modules/electron")), [__filename, "--native"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  });
  process.exit(result.status ?? 1);
}
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-historical-money-"));
process.env.BUSINESS_MANAGER_USER_DATA = runRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load;
Module._load = function (request, parent, main) {
  return request === "electron" ? { app: { getPath: () => runRoot } } : oldLoad.call(this, request, parent, main);
};
const store = require(path.join(project, "src/store"));
async function historicalCurrency(config, value) {
  try { await store.mutateActionInDatabase('desktop-system-record-save', { ...config, entity: 'configs', value }); }
  catch (error) {
    if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(store.getSqliteStorePath(), value);
  }
}
const results = [];
async function check(name, run) {
  try { await run(); results.push({ name, passed: true }); }
  catch (error) { results.push({ name, passed: false, error: error.stack }); process.exitCode = 1; }
}
async function createPaidUsdOrder() {
  const state = await store.loadState();
  const config = state.configs.find(row => row.code === "currency_code");
  const goods = state.goods[0], customer = state.customers[0];
  await historicalCurrency(config, 'USD');
  await store.mutateActionInDatabase("desktop-goods-save", { ...goods, price: 51, originalPrice: 51, stock: 1000, discount: 1, customerCommissionRate: 0 });
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, salesRep: customer.salesRep,
    items: [{ goodsId: goods.id, quantity: 2 }] })).order;
  await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { cashAmount: 51 }, collection: true, method: "现金" });
  await historicalCurrency(config, 'NGN');
  return order;
}
async function businessTables() { return (await store.queryBusinessBackupSnapshot()).snapshot.modules.business.tables; }
async function main() {
  await store.loadState();
  assert.equal(store.databaseEngineStatus().active, native ? "native" : "sqljs");
  await check("USD partial collection allocation stays exact in SQL after company switches to NGN", async () => {
    const order = await createPaidUsdOrder();
    const tables = await businessTables();
    const allocation = tables.order_payment_item_allocation.find(row => row.order_no === order.orderNo);
    assert.equal(allocation.payment_amount, 51);
    assert.equal(allocation.commission_base, 51);
  });
  await check("delete / restore repeats preserve USD principal, unpaid balance, signed cash and SQL snapshots", async () => {
    const order = await createPaidUsdOrder();
    for (let cycle = 0; cycle < 2; cycle++) {
      const deleted = await store.mutateDesktopOrderDeleteInDatabase({ orderNo: order.orderNo, reason: "isolated currency test" });
      assert.equal(deleted.order.deletedPreviousArrearsAmount, 51);
      assert.equal(deleted.financialAdjustment.orderAmount, -102);
      assert.equal(deleted.financialAdjustment.cashAmount, -51);
      assert.equal(deleted.financialAdjustment.currencyCode, "USD");
      const restored = await store.mutateDesktopOrderRestoreInDatabase({ orderNo: order.orderNo, reason: "isolated currency test" });
      assert.equal(restored.order.arrearsAmount, 51);
      assert.equal(restored.order.payableAmount, 102);
      assert.equal(restored.financialAdjustment.cashAmount, 51);
    }
    const tables = await businessTables();
    const payments = tables.order_payment.filter(row => row.order_no === order.orderNo);
    assert.deepEqual(payments.map(row => row.cash_amount), [51, -51, 51, -51, 51]);
    const adjustments = tables.financial_adjustment.filter(row => row.order_no === order.orderNo);
    assert.deepEqual(adjustments.map(row => row.order_amount), [-102, 102, -102, 102]);
    for (const row of adjustments) assert.equal(row.cash_amount, JSON.parse(row.payload_json).cashAmount);
    for (const row of tables.order_payment_tender.filter(row => row.order_no === order.orderNo)) {
      assert.equal(row.currency, "USD");
      assert.equal(row.amount, 51);
    }
    for (const row of tables.order_payment_item_allocation.filter(row => row.order_no === order.orderNo)) {
      assert.equal(row.payment_amount, JSON.parse(row.payload_json).paymentAmount);
      assert.equal(row.commission_base, JSON.parse(row.payload_json).commissionBase);
    }
  });
  await check("linked USD return uses original unit price after currency switch, then reverses exactly on deletion", async () => {
    const order = await createPaidUsdOrder();
    const before = await store.loadState();
    const customerBefore = before.customers.find(row => row.name === order.customer);
    const result = await store.mutateActionInDatabase("desktop-return-save", { sourceOrderNo: order.orderNo,
      customer: order.customer, salesRep: order.salesRep, items: [{ ...order.items[0], quantity: 1 }] });
    assert.equal(result.row.items[0].unitPrice, 51);
    assert.equal(result.row.grossReturnAmount, 51);
    assert.equal(result.row.receivableReduction, 51);
    assert.equal(result.row.deductionAmount, 0);
    assert.equal(result.row.currencyCode, "USD");
    const tables = await businessTables();
    assert.equal(tables.return_order.find(row => row.return_no === result.returnNo).deduction_amount, 0);
    const adjustedOrder = tables.sales_order.find(row => row.order_no === order.orderNo);
    assert.equal(adjustedOrder.return_receivable_reduction, 51);
    assert.equal(adjustedOrder.arrears_amount, 0);
    assert.equal(tables.return_order_item.find(row => row.return_no === result.returnNo).amount, 51);
    await store.mutateActionInDatabase("desktop-return-delete", { id: result.row.id, returnNo: result.returnNo, reason: "isolated currency test" });
    const after = await store.loadState();
    assert.equal(after.orders.find(row => row.orderNo === order.orderNo).arrearsAmount, 51);
    assert.equal(after.orders.find(row => row.orderNo === order.orderNo).paidAmount, 51);
    assert.equal(after.customers.find(row => row.id === customerBefore.id).returnBalance, customerBefore.returnBalance);
    assert.equal(after.goods.find(row => row.id === order.items[0].goodsId).stock, before.goods.find(row => row.id === order.items[0].goodsId).stock);
  });
  await check("three delete / restore cycles cannot create commission balance", async () => {
    const state = await store.loadState();
    const config = state.configs.find(row => row.code === "currency_code");
    await historicalCurrency(config, 'NGN');
    const customer = state.customers[0], goods = state.goods[0];
    const balance = async () => {
      const tables = (await store.queryBusinessBackupSnapshot()).snapshot.modules.commission.tables;
      return tables.customer_commission_account.find(row => row.customer_id === customer.id && row.currency_code === "NGN")?.available_balance || 0;
    };
    const startingBalance = await balance();
    assert.ok(startingBalance >= 100, "the isolated fixture has an existing commission wallet credit");
    await store.mutateActionInDatabase("desktop-goods-save", { ...goods, price: 1000, originalPrice: 1000, discount: 1, stock: 1000 });
    const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, salesRep: customer.salesRep,
      items: [{ goodsId: goods.id, quantity: 1 }] })).order;
    await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { commissionDeduction: 100 }, collection: true, method: "现金" });
    assert.equal(await balance(), startingBalance - 100);
    for (let cycle = 0; cycle < 3; cycle++) {
      await store.mutateDesktopOrderDeleteInDatabase({ orderNo: order.orderNo, reason: `wallet cycle ${cycle}` });
      assert.equal(await balance(), startingBalance, `delete ${cycle + 1} restores the original deduction once`);
      await store.mutateDesktopOrderRestoreInDatabase({ orderNo: order.orderNo, reason: `wallet cycle ${cycle}` });
      assert.equal(await balance(), startingBalance - 100, `restore ${cycle + 1} consumes the original deduction once`);
    }
    const tables = await businessTables();
    const allocations = tables.order_payment_item_allocation.filter(row => row.order_no === order.orderNo);
    assert.equal(allocations.reduce((sum, row) => sum + row.payment_amount, 0), 100, "signed history contains exactly one active payment");
  });
}
main().catch(error => { results.push({ name: "harness", passed: false, error: error.stack }); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ project, native, results }, null, 2));
  for (const result of results) console.log(`${result.passed ? "PASS" : "FAIL"} ${result.name}${result.passed ? "" : "\n" + result.error}`);
  console.log(`Evidence: ${runRoot}`);
});
