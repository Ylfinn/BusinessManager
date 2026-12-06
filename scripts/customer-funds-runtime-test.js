const assert = require("node:assert/strict");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = require("node:child_process").spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  }); process.exit(result.status ?? 1);
}
(async () => {
  const existingRoot = process.argv.find(value => value.startsWith("--reopen="))?.slice(9);
  if (existingRoot) {
    process.env.BUSINESS_MANAGER_USER_DATA = existingRoot;
    process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
    process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
    process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST = "1";
    const Module = require("node:module"), old = Module._load;
    Module._load = function (name, ...args) { return name === "electron" ? { app: { getPath: () => existingRoot } } : old.call(this, name, ...args); };
    const saved = await require("../src/store").queryBusinessBackupSnapshot();
    assert.equal(saved.schemaVersion, 10);
    assert.equal(saved.snapshot.modules.business.tables.customer_receipt.length, 3);
    assert.equal(saved.snapshot.modules.business.tables.customer_fund_source[0].available_minor, 0);
    console.log("CUSTOMER_FUNDS_COLD_REOPEN_PASS");
    return;
  }
  const f = await require("./fixtures/money-v2-runtime.cjs").createMoneyV2RuntimeFixture({ currency: "NGN", native });
  const { store } = f;
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: "admin" });
  const finance = (name, payload) => store.mutateFinanceInDatabase(name, { ...payload, actorId: 1, actorUsername: "admin" });
  const category = await action("desktop-goods-category-save", { name: "Funds products" });
  await action("desktop-sales-rep-save", { name: "Funds rep", baseSalary: "0", commissionRate: 0 });
  await action("desktop-customer-save", { name: "Funds customer", salesRep: "Funds rep", returnBalance: "0", commissionBalance: "0" });
  const customer = f.readTable("customer").find(row => row.name === "Funds customer");
  async function order(price, name) {
    const goods = await action("desktop-goods-save", { categoryId: category.id, name, size: name === "First" ? "8" : name === "Second" ? "10" : "12", color: "NATURE", originalPrice: price, stock: 10 });
    return (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, items: [{ goodsId: goods.id, quantity: 1 }], actor: "admin" })).order;
  }
  const first = await order("10000", "First"), second = await order("2000", "Second");
  await finance("desktop-finance-account-save", { name: "Funds bank", accountType: "bank", bankName: "Test bank", accountNumber: "0001", currency: "NGN", openingBalance: "0", openingDate: "2026-01-01" });
  const accountId = f.readTable("finance_account")[0].id;
  const generation = f.readTable("app_meta").find(row => row.key === "ledger_generation").value;
  const revision = () => f.readTable("dashboard_revision")[0].revision;
  let sequence = 0;
  const request = payload => ({ ...payload, customerId: customer.id, actorId: 1, ledgerGeneration: generation,
    expectedLedgerRevision: revision(), requestId: `runtime-${++sequence}` });
  const funds = (suffix, payload) => store.mutateCustomerFundsInDatabase(`desktop-customer-funds-${suffix}`, request(payload));
  const transactionCount = () => f.readTable("finance_transaction").length;
  await assert.rejects(funds("receive", { accountId, amount: "12050" }), { code: "CUSTOMER_FUNDS_LINK_REQUIRED" });
  assert.equal(transactionCount(), 0);
  await finance("desktop-finance-link-toggle", { enabled: 1 });
  const incoming = request({ accountId, amount: "12050", receivedAt: "2026-06-01T12:00:00.000Z", voucher: "fixture receipt",
    orderAllocations: [{ orderNo: first.orderNo, amount: "10000" }] });
  const received = await store.mutateCustomerFundsInDatabase("desktop-customer-funds-receive", incoming);
  assert.equal(transactionCount(), 1);
  assert.equal(f.readTable("finance_transaction")[0].amount, 1205000);
  assert.equal(received.balances[0].availableMinor, 205000);
  const firstPayment = f.readTable("order_payment").find(row => row.order_no === first.orderNo);
  assert.equal(firstPayment.cash_amount, 1000000); assert.equal(firstPayment.prepayment_deduction, 0); assert.equal(firstPayment.remaining, 0);
  const receiptReport = await store.queryDatabaseStats({module:"dailySales",filters:{currencyCode:"NGN"},page:1,pageSize:100});
  assert.equal(receiptReport.summary.actualReceived,1205000,"earlier receipt allocated today is counted as actual income only once");
  assert.equal(receiptReport.rows.find(row=>row.date===firstPayment.pay_time.slice(0,10)).actualReceived,0,"allocation day does not receive the same cash again");
  assert.equal((await store.mutateCustomerFundsInDatabase("desktop-customer-funds-receive", incoming)).replayed, true);
  assert.equal(transactionCount(), 1);
  await assert.rejects(finance("desktop-finance-link-toggle", { enabled: 0 }), { code: "CUSTOMER_FUNDS_DISABLE_BLOCKED" });
  const before = { sources: f.readTable("customer_fund_source"), receipts: f.readTable("customer_receipt"), counters: f.readTable("business_no_counter"), payments: f.readTable("order_payment") };
  await assert.rejects(funds("receive", { accountId, amount: "2000", orderAllocations: [{ orderNo: second.orderNo, amount: "1000" }, { orderNo: "missing", amount: "1000" }] }), { code: "CUSTOMER_FUNDS_ORDER_SCOPE" });
  assert.equal(transactionCount(), 1);
  for (const [name, table] of [["sources", "customer_fund_source"], ["receipts", "customer_receipt"], ["counters", "business_no_counter"], ["payments", "order_payment"]]) assert.deepEqual(f.readTable(table), before[name]);
  await funds("allocate", { orderAllocations: [{ orderNo: second.orderNo, amount: "1000" }] });
  const partialId = f.readTable("order_payment").find(row => row.order_no === second.orderNo).id;
  await funds("allocate", { orderAllocations: [{ orderNo: second.orderNo, amount: "1000" }] });
  assert(f.readTable("order_payment").some(row => row.id === partialId), "partial collections preserve referenced payment IDs");
  for (const payment of f.readTable("order_payment").filter(row => row.order_no === second.orderNo)) {
    assert.equal(payment.cash_amount, 0); assert.equal(payment.prepayment_deduction, 100000);
  }
  assert.equal(transactionCount(), 1);
  assert.equal(f.readTable("customer_fund_source").reduce((sum, row) => sum + row.available_minor, 0), 5000);
  const draft = await funds("refund-draft", { amount: "50", reason: "退还多付款尾款", sourceKind: "prepayment" });
  await funds("refund-reserve", { refundId: draft.refundId });
  assert.equal(f.readTable("customer_fund_source")[0].available_minor, 0);
  assert.equal(f.readTable("customer_fund_source")[0].reserved_minor, 5000);
  await assert.rejects(finance("desktop-finance-link-toggle", { enabled: 0 }), { code: "CUSTOMER_FUNDS_DISABLE_BLOCKED" });
  await funds("refund-cancel", { refundId: draft.refundId });
  const nextDraft = await funds("refund-draft", { amount: "50", reason: "实际退还尾款", sourceKind: "prepayment" });
  await funds("refund-reserve", { refundId: nextDraft.refundId });
  for (const paidAt of ["2026-05-01T12:00:00.000Z", "2030-01-01T12:00:00.000Z"]) {
    await assert.rejects(funds("refund-pay", { refundId: nextDraft.refundId, accountId, paidAt }), { code: "CUSTOMER_REFUND_DATE_INVALID" });
    assert.equal(transactionCount(), 1);
    assert.equal(f.readTable("customer_refund").find(row => row.id === nextDraft.refundId).status, "reserved");
  }
  await finance("desktop-finance-account-save", { name: "Empty cash", accountType: "cash", currency: "NGN", openingBalance: "0", openingDate: "2026-01-01" });
  const emptyId = f.readTable("finance_account").find(row => row.name === "Empty cash").id;
  await assert.rejects(funds("refund-pay", { refundId: nextDraft.refundId, accountId: emptyId }), /余额/);
  assert.equal(f.readTable("customer_refund").find(row => row.id === nextDraft.refundId).status, "reserved");
  await funds("refund-pay", { refundId: nextDraft.refundId, accountId, voucher: "paid" });
  assert.equal(transactionCount(), 2);
  const entries = f.readTable("finance_transaction");
  assert.equal(entries.reduce((total, row) => total + (row.transaction_type === "income" ? row.amount : -row.amount), 0), 1200000);
  assert.equal(f.readTable("customer_fund_source")[0].available_minor + f.readTable("customer_fund_source")[0].reserved_minor, 0);
  await finance("desktop-finance-link-toggle", { enabled: 0 });
  await finance("desktop-finance-link-toggle", { enabled: 1 });
  assert.equal(transactionCount(), 2, "re-enabling never rebooks receipts");
  const combination = await order("100", "Combination");
  await funds("receive", { accountId, amount: "50" });
  const combined = await funds("receive", { accountId, amount: "50", orderAllocations: [{ orderNo: combination.orderNo, amount: "50", prepaymentDeduction: "50" }] });
  assert.equal(combined.applications[0].remainingMinor, 0);
  const combinedPayment = f.readTable("order_payment").find(row => row.order_no === combination.orderNo);
  assert.equal(combinedPayment.cash_amount, 5000); assert.equal(combinedPayment.prepayment_deduction, 5000); assert.equal(combinedPayment.amount, 10000);
  assert.equal(transactionCount(), 4);
  const backup = await store.queryBusinessBackupSnapshot();
  assert.equal(backup.schemaVersion, 10); assert.equal(backup.amountFormatVersion, 2); assert.equal(backup.snapshot.version, 4);
  assert.equal(backup.snapshot.modules.business.tables.customer_receipt.length, 3);
  assert.equal(backup.snapshot.modules.business.tables.customer_refund.filter(row => row.status === "paid").length, 1);
  const replay = await store.mutateCustomerFundsInDatabase("desktop-customer-funds-receive", incoming);
  assert.equal(replay.replayed, true);
  assert.equal(replay.balances[0].availableMinor, 0, "a delayed retry must not present an obsolete customer balance");
  assert.equal(transactionCount(), 4);
  const child = require("node:child_process").spawnSync(process.execPath, [__filename, `--reopen=${f.root}`, ...(native ? ["--native"] : [])], {
    env: process.env, windowsHide: true, encoding: "utf8"
  });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /CUSTOMER_FUNDS_COLD_REOPEN_PASS/);
  console.log(`CUSTOMER_FUNDS_RUNTIME_PASS ${native ? "native" : "sqljs"} (bank once, multi-order atomicity, partial allocations, stable payment IDs, refund holds/payment, switch guards)`);
  console.log(`Evidence: ${f.root}`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
