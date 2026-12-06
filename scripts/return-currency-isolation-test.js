// FIN-02: all return credits and collection deductions stay in their currency.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), Module = require("node:module");
const { spawnSync } = require("node:child_process");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const child = spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, "--native"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit", windowsHide: true
  });
  process.exit(child.status ?? 1);
}
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-return-currency-"));
process.env.BUSINESS_MANAGER_USER_DATA = runRoot;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load;
Module._load = function (name, parent, main) {
  return name === "electron" ? { app: { getPath: () => runRoot } } : oldLoad.call(this, name, parent, main);
};
const store = require("../src/store");
async function historicalCurrency(config, value) {
  try { await store.mutateActionInDatabase('desktop-system-record-save', { ...config, entity: 'configs', value }); }
  catch (error) {
    if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(store.getSqliteStorePath(), value);
  }
}
const evidence = { native, expected: "USD return credit cannot settle an NGN order; denial leaves all relational tables unchanged" };
(async () => {
  let state = await store.loadState();
  const config = state.configs.find(row => row.code === "currency_code"), goods = state.goods[0], rep = state.salesReps[0];
  const customerName = "Isolated Currency Customer";
  await store.mutateActionInDatabase("desktop-customer-save", { name: customerName, salesRep: rep.name, returnBalance: 0, commissionBalance: 0 });
  await historicalCurrency(config, 'USD');
  await store.mutateActionInDatabase("desktop-goods-save", { ...goods, originalPrice: 1000, price: 1000, discount: 1, stock: 100, customerCommissionRate: 0 });
  const create = async () => (await store.mutateDesktopOrderCreateInDatabase({ customer: customerName, salesRep: rep.name, items: [{ goodsId: goods.id, quantity: 1 }] })).order;
  const usd = await create();
  await store.mutateOrderPaymentInDatabase({ orderNo: usd.orderNo, parts: { cashAmount: 1000 }, collection: true, method: "现金" });
  await historicalCurrency(config, 'NGN');
  const returned = await store.mutateActionInDatabase("desktop-return-save", { sourceOrderNo: usd.orderNo, customer: customerName, salesRep: rep.name, items: usd.items });
  assert.equal(returned.row.currencyCode, "USD"); assert.equal(returned.row.deductionAmount, 1000);
  const ngn = await create(); assert.equal(ngn.currencyCode, "NGN");
  const before = (await store.queryBusinessBackupSnapshot()).snapshot.modules;
  let failure;
  try { await store.mutateOrderPaymentInDatabase({ orderNo: ngn.orderNo, parts: { returnDeduction: 1000 }, collection: true, method: "现金" }); }
  catch (error) { failure = { code: error.code, message: error.message }; }
  state = await store.loadState();
  const after = state.orders.find(row => row.orderNo === ngn.orderNo);
  Object.assign(evidence, { rejection: failure || null, usdReturnAmount: 1000, ngnPaidAmount: after.paidAmount, ngnArrearsAmount: after.arrearsAmount });
  assert.ok(failure, "USD 1000 was accepted as NGN 1000: missing currency isolation");
  assert.match(failure.message, /NGN.*币种|币种.*NGN/);
  assert.deepEqual((await store.queryBusinessBackupSnapshot()).snapshot.modules, before, "rejected collection must roll back all business tables");
  const balanceRows = async () => (await store.queryBusinessBackupSnapshot()).snapshot.modules.business.tables.customer_return_account;
  const customer = state.customers.find(row => row.name === customerName);
  const balances = async () => Object.fromEntries((await balanceRows()).filter(row => row.customer_id === customer.id).map(row => [row.currency_code, row.available_balance]));
  assert.equal((await balances()).USD, 1000);
  assert.equal((await store.queryDatabaseDetail({ module: "orders", businessNo: ngn.orderNo })).row.customerReturnBalance, 0);
  await historicalCurrency(config, 'USD');
  const usdSecond = await create();
  await historicalCurrency(config, 'NGN');
  const collected = await store.mutateOrderPaymentInDatabase({ orderNo: usdSecond.orderNo, parts: { returnDeduction: 400 }, collection: true, method: "现金" });
  assert.equal(collected.order.customerReturnBalance, 600);
  assert.equal((await balances()).USD, 600);
  for (let cycle = 0; cycle < 3; cycle++) {
    await store.mutateDesktopOrderDeleteInDatabase({ orderNo: usdSecond.orderNo, reason: "currency account lifecycle" });
    assert.equal((await balances()).USD, 1000);
    await store.mutateDesktopOrderRestoreInDatabase({ orderNo: usdSecond.orderNo, reason: "currency account lifecycle" });
    assert.equal((await balances()).USD, 600);
  }
  await store.mutateOrderPaymentInDatabase({ orderNo: ngn.orderNo, parts: { cashAmount: 1000 }, collection: true, method: "现金" });
  await store.mutateActionInDatabase("desktop-return-save", { sourceOrderNo: ngn.orderNo, customer: customerName, salesRep: rep.name, items: ngn.items });
  assert.deepEqual(await balances(), { NGN: 1000, USD: 600 });
  const ngnSecond = await create();
  await store.mutateOrderPaymentInDatabase({ orderNo: ngnSecond.orderNo, parts: { returnDeduction: 300 }, collection: true, method: "现金" });
  assert.deepEqual(await balances(), { NGN: 700, USD: 600 });
  for (const [currencyCode, expected] of [["USD", 600], ["NGN", 700]]) {
    const ledger = await store.queryDatabaseList({ module: "returnAccountLedger", filters: { exactCustomer: customerName, customerId: customer.id, currencyCode }, page: 1, pageSize: 100 });
    assert.equal(ledger.summary.availableBalance, expected);
    assert.equal(ledger.rows[0].current, expected, "the latest running balance agrees with the authoritative currency account");
    assert.ok(ledger.rows.every(row => row.currencyCode === currencyCode));
    if (currencyCode === "USD") assert.equal(ledger.rows.filter(row => row.type === "订单删除冲销").length, 3);
  }
  const backup = await store.queryBusinessBackupSnapshot();
  assert.equal(backup.schemaVersion, 8); assert.equal(backup.snapshot.amountFormatVersion, 1);
  const beforeRestore = await balanceRows();
  await store.importStateAndAiSnapshot(backup.snapshot.data, backup.snapshot.ai, null, backup.snapshot);
  assert.deepEqual(await balanceRows(), beforeRestore);
  assert.deepEqual(await balances(), { NGN: 700, USD: 600 });
  Object.assign(evidence, { independentBalances: await balances(), repeatedLifecycle: 3, fullBackupRoundTrip: true });
  evidence.passed = true;
  console.log("RETURN_CURRENCY_ISOLATION_PASS");
})().catch(error => { evidence.passed = false; evidence.error = error.stack; console.error(error.stack); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify(evidence, null, 2)); console.log(`Evidence: ${runRoot}`);
});
