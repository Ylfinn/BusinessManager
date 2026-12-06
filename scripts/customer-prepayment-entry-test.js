const assert = require("node:assert/strict");
const fs = require("node:fs");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = require("node:child_process").spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, "--native"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  });
  process.exit(result.status ?? 1);
}
let fixture;
(async () => {
  fixture = await require("./fixtures/money-v2-runtime.cjs").createMoneyV2RuntimeFixture({ currency: "NGN", native });
  const { store, readTable } = fixture;
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: "admin", actorId: 1 });
  const finance = (name, payload) => store.mutateFinanceInDatabase(name, { ...payload, actorId: 1, actorUsername: "admin" });
  const customerIds = [];
  await action("desktop-sales-rep-save", { name: "测试销售", baseSalary: "0", commissionRate: 0 });
  for (const name of ["预收客户甲", "预收客户乙"]) customerIds.push((await action("desktop-customer-save", { name, salesRep: "测试销售" })).id);
  await finance("desktop-finance-account-save", { name: "测试银行", accountType: "cash", currency: "NGN", openingBalance: "0", openingDate: "2026-01-01" });
  await finance("desktop-finance-link-toggle", { enabled: 1 });
  const accountId = readTable("finance_account")[0].id;
  const generation = readTable("app_meta").find(row => row.key === "ledger_generation").value;
  const funds = (customerId, payload, options) => store.mutateCustomerFundsInDatabase("desktop-customer-funds-receive", {
    customerId, accountId, actorId: 1, requestId: require("node:crypto").randomUUID(), ledgerGeneration: generation,
    expectedLedgerRevision: readTable("dashboard_revision")[0].revision, ...payload
  }, options);
  const balance = customerId => readTable("customer_fund_source").filter(row => row.customer_id === customerId && row.source_kind === "prepayment")
    .reduce((total, row) => total + row.available_minor, 0);
  const bank = () => readTable("finance_transaction").reduce((total, row) => total + (row.transaction_type === "expense" ? -row.amount : row.amount), 0);
  await funds(customerIds[0], { amount: "2500" });
  const categoryId = readTable("finance_category").find(row => JSON.parse(row.payload_json).systemSource === "customer_receipt").id;
  const ordinaryCategory = readTable("finance_category").find(row => row.name === "其他营业收入").id;
  const manualRows = [];
  for (const customerId of customerIds) {
    const result = await finance("desktop-finance-transaction-post", { accountId, categoryId: ordinaryCategory, amount: "10000", transactionType: "income",
      counterparty: readTable("customer").find(row => row.id === customerId).name, occurredAt: "2026-11-29 10:00:00" });
    manualRows.push(result.transaction);
  }
  const database = new fixture.SQL.Database(fs.readFileSync(fixture.file));
  try {
    database.run("UPDATE finance_category SET payload_json=json_set(payload_json,'$.manualEnabled',1) WHERE id=$id", { $id: categoryId });
    database.run("UPDATE finance_transaction SET category_id=$category WHERE source_type='manual'", { $category: categoryId });
    fs.writeFileSync(fixture.file, Buffer.from(database.export()));
  } finally { database.close(); }
  const categories = await store.queryDatabaseList({ module: "financeCategories", pageSize: 100, filters: { manualOnly: true } });
  assert(!categories.rows.some(row => row.id === categoryId), "legacy manually-enabled receipt category must not be offered");
  await assert.rejects(finance("desktop-finance-category-set-status", { categoryId, enabled: true }), /不能启用普通手工录入/);
  await assert.rejects(finance("desktop-finance-transaction-post", { accountId, categoryId, amount: "100", transactionType: "income" }), /登记客户预收款/);
  assert.equal(balance(customerIds[0]), 250000);
  assert.equal(balance(customerIds[1]), 0);
  const before = { bank: bank(), transactions: readTable("finance_transaction"), receipts: readTable("customer_receipt") };
  const request = { amount: "10000", manualTransactionId: manualRows[0].id, reason: "确认原收入属于客户甲", requestId: "reclassify-a" };
  await funds(customerIds[0], request, { preview: true });
  assert.deepEqual(readTable("finance_transaction"), before.transactions, "preview leaves bank untouched");
  assert.deepEqual(readTable("customer_receipt"), before.receipts, "preview leaves customer untouched");
  await assert.rejects(funds(customerIds[0], { ...request, amount: "9999" }), { code: "CUSTOMER_RECEIPT_MANUAL_INVALID" });
  const result = await funds(customerIds[0], request);
  assert.equal(result.bankChanged, false);
  assert.equal(balance(customerIds[0]), 1250000);
  assert.equal(bank(), before.bank, "reclassification must not duplicate bank income");
  await funds(customerIds[0], request);
  assert.equal(balance(customerIds[0]), 1250000, "replayed operation credits once");
  await assert.rejects(funds(customerIds[1], { ...request, requestId: "reuse-wrong-customer" }), { code: "CUSTOMER_RECEIPT_MANUAL_INVALID" });
  await funds(customerIds[1], { amount: "10000", manualTransactionId: manualRows[1].id, reason: "确认原收入属于客户乙" });
  assert.equal(balance(customerIds[1]), 1000000);
  assert.equal(balance(customerIds[0]), 1250000, "customer balances remain independent");
  assert.equal(bank(), before.bank);
  assert(readTable("finance_transaction").filter(row => manualRows.some(original => original.id === row.id)).every(row => row.status === "reversed"));
  const backup = await store.queryBusinessBackupSnapshot();
  await store.queryBusinessBackupInfo(backup.snapshot);
  console.log(`CUSTOMER_PREPAYMENT_ENTRY_PASS ${native ? "native" : "sqljs"}`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  if (fixture) require("./test-paths").removeDir(fixture.root);
});
