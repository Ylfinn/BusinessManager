const assert = require("node:assert/strict");
const native = process.argv.includes("--native");
if (native && !process.versions.electron) {
  const result = require("node:child_process").spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: "inherit"
  }); process.exit(result.status ?? 1);
}
(async () => {
  const f = await require("./fixtures/money-v2-runtime.cjs").createMoneyV2RuntimeFixture({ currency: "NGN", native });
  const { store } = f;
  const compatibilityBefore = f.readTable("app_state");
  const beforePreview = f.readTable("business_no_counter");
  assert.match((await store.previewBusinessNo({ prefix: "CR", date: "2026-06-01T23:30:00.000Z" })).businessNo, /^CR-20260602-/);
  assert.match((await store.previewBusinessNo({ prefix: "RF", date: "2026-06-02 00:30:00" })).businessNo, /^RF-20260602-/);
  assert.deepEqual(f.readTable("business_no_counter"), beforePreview, "preview never reserves a number");
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: "admin", actorId: 1 });
  const finance = (name, payload) => store.mutateFinanceInDatabase(name, { ...payload, actorId: 1, actorUsername: "admin" });
  const category = await action("desktop-goods-category-save", { name: "Lifecycle goods" });
  await action("desktop-sales-rep-save", { name: "Rep", baseSalary: "0", commissionRate: 0 });
  await action("desktop-customer-save", { name: "Buyer", salesRep: "Rep", returnBalance: "0", commissionBalance: "0" });
  const customer = f.readTable("customer").find(row => row.name === "Buyer");
  const goods = await action("desktop-goods-save", { categoryId: category.id, name: "Item", size: "8", color: "NATURE", originalPrice: "3000", stock: 10 });
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, items: [{ goodsId: goods.id, quantity: 1 }], actor: "admin" })).order;
  await finance("desktop-finance-account-save", { name: "Bank", accountType: "cash", currency: "NGN", openingBalance: "0", openingDate: "2026-01-01" });
  const accountId = f.readTable("finance_account")[0].id;
  await finance("desktop-finance-link-toggle", { enabled: 1 });
  const generation = f.readTable("app_meta").find(row => row.key === "ledger_generation").value;
  let seq = 0;
  const funds = (suffix, payload) => store.mutateCustomerFundsInDatabase(`desktop-customer-funds-${suffix}`, { ...payload, customerId: customer.id,
    actorId: 1, ledgerGeneration: generation, expectedLedgerRevision: f.readTable("dashboard_revision")[0].revision, requestId: `lifecycle-${++seq}` });
  const request = { orderNo: order.orderNo, id: order.id, actorId: 1, actor: "admin", reason: "录入错误测试" };
  const remove = () => store.mutateDesktopOrderDeleteInDatabase(request);
  const restore = () => store.mutateDesktopOrderRestoreInDatabase(request);
  const available = () => f.readTable("customer_fund_source").reduce((total, row) => total + row.available_minor, 0);
  await funds("receive", { accountId, amount: "3000", orderAllocations: [{ orderNo: order.orderNo, amount: "1000" }] });
  await funds("allocate", { orderAllocations: [{ orderNo: order.orderNo, amount: "2000" }] });
  assert.equal(available(), 0);
  const { rejectsResignedBackup } = require("./fixtures/backup-integrity.cjs");
  const allocatedBackup = (await store.queryBusinessBackupSnapshot()).snapshot;
  await rejectsResignedBackup(store, allocatedBackup, (_, tables) => {
    const use = tables.customer_fund_movement.find(row => row.movement_kind === "use");
    use.available_delta += 10000;
    tables.customer_fund_source.find(row => row.id === use.source_id).available_minor += 10000;
  }, /来源净分配不守恒/);
  await rejectsResignedBackup(store, allocatedBackup, (_, tables) => {
    const original = tables.customer_fund_source[0];
    const fake = { ...original, id: "fabricated-opening", origin_type: "opening", origin_id: "no-document", amount_minor: 50000, available_minor: 50000, reserved_minor: 0 };
    tables.customer_fund_source.push(fake);
    const creation = tables.customer_fund_movement.find(row => row.movement_kind === "create");
    tables.customer_fund_movement.push({ ...creation, id: Math.max(...tables.customer_fund_movement.map(row => row.id)) + 1, source_id: fake.id,
      available_delta: 50000, target_type: "opening", target_id: "no-document" });
  }, /期初缺少一致的核对、来源或备份证据/);
  await finance("desktop-finance-link-toggle", { enabled: 0 });
  await assert.rejects(remove(), { code: "CUSTOMER_FUNDS_LINK_REQUIRED" });
  assert.equal(f.readTable("goods").find(row => row.id === goods.id).stock, 9);
  await finance("desktop-finance-link-toggle", { enabled: 1 });
  await remove();
  assert.equal(available(), 300000);
  assert.equal(f.readTable("finance_transaction").length, 1, "deletion does not pay money back to the customer");
  assert.equal(f.readTable("goods").find(row => row.id === goods.id).stock, 10);
  const records = f.readTable("order_payment");
  assert.equal(records.reduce((total, row) => total + row.prepayment_deduction, 0), 0);
  await restore();
  assert.equal(available(), 0);
  assert.equal(f.readTable("goods").find(row => row.id === goods.id).stock, 9);
  await remove();
  assert.equal(available(), 300000, "repeated delete/restore releases only the currently allocated sources");
  const refund = await funds("refund-draft", { sourceKind: "prepayment", amount: "1000", reason: "已实际退还" });
  await funds("refund-reserve", { refundId: refund.refundId });
  await assert.rejects(restore(), { code: "CUSTOMER_FUNDS_INSUFFICIENT" });
  await funds("refund-pay", { refundId: refund.refundId, accountId });
  await funds("receive", { accountId, amount: "1000" });
  assert.equal(available(), 300000);
  const before = Object.fromEntries(["goods", "sales_order", "order_payment", "customer_fund_source", "customer_fund_movement", "audit_log"].map(table => [table, f.readTable(table)]));
  await assert.rejects(restore(), { code: "CUSTOMER_FUNDS_INSUFFICIENT" });
  for (const [table, rows] of Object.entries(before)) assert.deepEqual(f.readTable(table), rows, `${table} unchanged when original funds were refunded`);
  assert.equal(f.readTable("finance_transaction").length, 3);
  assert.deepEqual(f.readTable("app_state"), compatibilityBefore, "ordinary V2 writes do not rewrite the full compatibility snapshot");
  const authorityBefore = f.readTable("sales_order");
  await store.saveCompatibilitySnapshot({ orders: [] });
  assert.deepEqual(f.readTable("sales_order"), authorityBefore, "explicit snapshot maintenance never overwrites business rows");
  assert.equal(JSON.parse(f.readTable("app_state")[0].value).orders.length, authorityBefore.length, "V2 snapshots ignore stale caller arrays");
  const backup = await store.queryBusinessBackupSnapshot();
  await store.queryBusinessBackupInfo(backup.snapshot);
  await rejectsResignedBackup(store, backup.snapshot, (snapshot, tables) => {
    const row = tables.sales_order.find(row => row.id === order.id), payload = JSON.parse(row.payload_json);
    delete payload.fundsRelease; row.payload_json = JSON.stringify(payload);
    delete snapshot.data.orders.find(row => row.id === order.id).fundsRelease;
  }, /资金释放快照与原流水不一致/);
  await rejectsResignedBackup(store, backup.snapshot, (_, tables) => {
    const paid = tables.customer_refund.find(row => row.status === "paid");
    const copyId = "duplicate-paid-refund";
    tables.customer_refund.push({ ...paid, id: copyId, refund_no: "RF-DUPLICATE" });
    // Preserve the new original-operation identity invariant so this probe
    // still reaches the distinct duplicate bank/refund allocation check.
    tables.customer_fund_operation.push({...tables.customer_fund_operation.find(row=>row.id===paid.id),id:copyId,request_key:copyId});
    tables.customer_fund_reservation.push({ ...tables.customer_fund_reservation.find(row => row.id === paid.id), id: copyId });
    let lastId = Math.max(...tables.customer_fund_movement.map(row => row.id));
    for (const row of tables.customer_fund_movement.filter(row => row.target_type === "refund" && row.target_id === paid.id)) {
      tables.customer_fund_movement.push({ ...row, id: ++lastId, target_id: copyId });
      if (row.movement_kind === "reserve") tables.customer_fund_source.find(source => source.id === row.source_id).available_minor += row.available_delta;
    }
  }, /退款与来源或银行支出不一致/);
  const withoutCounters = structuredClone(backup.snapshot);
  withoutCounters.modules.business.tables.business_no_counter = [];
  require("./fixtures/backup-integrity.cjs").signSnapshot(withoutCounters);
  const db = new f.SQL.Database(require("node:fs").readFileSync(f.file));
  db.run("DELETE FROM business_no_counter");
  require("node:fs").writeFileSync(f.file, Buffer.from(db.export())); db.close();
  await store.importStateAndAiSnapshot(null, null, null, withoutCounters);
  for (const [table, field, prefix] of [["customer_receipt", "receipt_no", "CR"], ["customer_refund", "refund_no", "RF"]]) {
    for (const row of f.readTable(table)) {
      const parts = require("../src/shared/business-number").parseBusinessNo(row[field]);
      const preview = await store.previewBusinessNo({ prefix, date: parts.day });
      assert(preview.sequence > parts.sequence, "restored receipts and refunds never reuse issued numbers");
    }
  }
  const directPrepaymentOrder = await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name,
    items: [{ goodsId: goods.id, quantity: 1 }], actor: "admin" });
  await store.mutateOrderPaymentInDatabase({ orderNo: directPrepaymentOrder.order.orderNo,
    parts: { cashAmount: "0", prepaymentDeduction: "1000", returnDeduction: "0", commissionDeduction: "0" },
    collection: true, actor: "admin", actorId: 1, actorUsername: "admin", source: "订单收款", method: "预收核销" });
  const directPaymentRow = f.readTable("order_payment").find(row => row.order_no === directPrepaymentOrder.order.orderNo);
  assert.equal(directPaymentRow.prepayment_deduction, 100000);
  assert.equal(f.readTable("customer_fund_order_application").some(row => row.payment_id === directPaymentRow.id && row.amount_minor === 100000), true);
  assert.equal(f.readTable("customer_fund_movement").filter(row => row.target_type === "order_payment" && row.target_id === String(directPaymentRow.id)
    && row.movement_kind === "use").reduce((sum, row) => sum - row.available_delta, 0), 100000);
  assert.equal(f.readTable("customer_fund_source").filter(row => row.customer_id === customer.id && row.source_kind === "prepayment")
    .reduce((sum, row) => sum + row.available_minor, 0), 200000, "the direct collection modal consumes exactly the selected prepayment amount");
  console.log(`CUSTOMER_FUNDS_ORDER_LIFECYCLE_PASS ${native ? "native" : "sqljs"}`);
  console.log(`Evidence: ${f.root}`);
})().catch(error => { console.error(error.stack, error.details || ''); process.exitCode = 1; });
