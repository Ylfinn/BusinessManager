const assert = require("node:assert/strict");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = require("node:child_process").spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  });
  process.exit(result.status ?? 1);
}
(async () => {
  const currency = process.argv.includes("--ngn") ? "NGN" : "USD";
  const fixture = await require("./fixtures/money-v2-runtime.cjs").createMoneyV2RuntimeFixture({ currency, native });
  const { store } = fixture;
  const commission = process.argv.includes("--commission");
  if (commission) {
    const draft = await store.mutateCustomerCommissionInDatabase("desktop-commission-setup-revise", { actor: "admin" });
    await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save", {
      versionId: draft.versionId, name: "V2 product commission", currencyCode: currency, type: "product_rate", fulfillmentType: "monthly", actor: "admin"
    });
    await store.mutateCustomerCommissionInDatabase("desktop-commission-setup-confirm", { versionId: draft.versionId, confirmed: true, actor: "admin" });
  }
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: "admin" });
  const category = await action("desktop-goods-category-save", { name: "V2 integration" });
  const goods = await action("desktop-goods-save", { categoryId: category.id, name: "Exact price", color: "NATURE", size: "8",
    originalPrice: currency === "USD" ? "14.50" : "100", discount: currency === "USD" ? 0.29 : 0.95, stock: 10, customerCommissionRate: commission ? 0.1 : 0 });
  const savedGoods = fixture.readTable("goods").find(row => row.id === goods.id);
  assert.equal(savedGoods.price, currency === "USD" ? 421 : 10000);
  await action("desktop-sales-rep-save", { name: "V2 Rep", baseSalary: "0", commissionRate: 0 });
  const customer = await action("desktop-customer-save", { name: "V2 Customer", salesRep: "V2 Rep", returnBalance: "0", commissionBalance: "0" });
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: "V2 Customer", items: [{ goodsId: goods.id, quantity: 3 }], actor: "admin" })).order;
  assert.equal(order.orderAmount, currency === "USD" ? 1263 : 30000);
  assert.equal(order.commissionRuleSnapshot?.amountFormatVersion, 2, "the actual order must lock the V2 rule representation");
  assert.equal(fixture.readTable("sales_order").find(row => row.order_no === order.orderNo).order_amount, order.orderAmount);
  const result = await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo,
    parts: { cashAmount: currency === "USD" ? "12.63" : "300" }, collection: true, method: "现金", actor: "admin" });
  assert.equal(result.remaining, 0);
  if (commission) {
    assert.equal(result.paymentRecord.commissionEarned, currency === "USD" ? 126 : 0);
    assert.equal(fixture.readTable("customer_commission_ledger").find(row => row.order_no === order.orderNo).earned_amount, currency === "USD" ? 126 : 0);
  }
  assert.equal(fixture.readTable("order_payment").find(row => row.order_no === order.orderNo).cash_amount, order.orderAmount);
  assert.equal(fixture.readTable("goods").find(row => row.id === goods.id).stock, 7);
  console.log(`MONEY_V2_RUNTIME_PASS ${currency} ${native ? "native" : "sqljs"} (real SQLite scoped goods/order/payment; integration-only ledger)`);
  console.log(`Evidence: ${fixture.root}`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
