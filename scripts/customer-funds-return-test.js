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
  if (process.argv.includes("--commission")) {
    const draft = await store.mutateCustomerCommissionInDatabase("desktop-commission-setup-revise", { actor: "admin" });
    await store.mutateCustomerCommissionInDatabase("desktop-commission-rule-save", { versionId: draft.versionId, name: "Return product commission",
      currencyCode: "NGN", type: "product_rate", fulfillmentType: "monthly", actor: "admin" });
    await store.mutateCustomerCommissionInDatabase("desktop-commission-setup-confirm", { versionId: draft.versionId, confirmed: true, actor: "admin" });
  }
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: "admin", actorId: 1 });
  const finance = (name, payload) => store.mutateFinanceInDatabase(name, { ...payload, actorId: 1, actorUsername: "admin" });
  const category = await action("desktop-goods-category-save", { name: "Return goods" });
  await action("desktop-sales-rep-save", { name: "Rep", baseSalary: "0", commissionRate: 0 });
  await action("desktop-customer-save", { name: "Buyer", salesRep: "Rep", returnBalance: "0", commissionBalance: "0" });
  const customer = f.readTable("customer").find(row => row.name === "Buyer");
  const goods = await action("desktop-goods-save", { categoryId: category.id, name: "Item", size: "8", color: "NATURE", originalPrice: "1000", stock: 100, customerCommissionRate: process.argv.includes("--commission") ? 0.1 : 0 });
  const order = async () => (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, items: [{ goodsId: goods.id, quantity: 10 }], actor: "admin" })).order;
  const returnGoods = (source, quantity) => action("desktop-return-save", { customer: customer.name, sourceOrderNo: source.orderNo,
    items: [{ goodsId: goods.id, sourceOrderLineId: source.items[0].lineId, size: "8", color: "NATURE", quantity, unitPrice: "1000" }] });
  const generation = f.readTable("app_meta").find(row => row.key === "ledger_generation").value;
  let seq = 0;
  const funds = (suffix, payload) => store.mutateCustomerFundsInDatabase(`desktop-customer-funds-${suffix}`, { ...payload, customerId: customer.id,
    actorId: 1, ledgerGeneration: generation, expectedLedgerRevision: f.readTable("dashboard_revision")[0].revision, requestId: `returns-${++seq}` });
  await finance("desktop-finance-account-save", { name: "Bank", accountType: "bank", bankName: "Test", accountNumber: "0001", currency: "NGN", openingBalance: "0", openingDate: "2026-01-01" });
  const accountId = f.readTable("finance_account")[0].id;
  await finance("desktop-finance-link-toggle", { enabled: 1 });
  const unpaid = await order();
  const unpaidReturn = await returnGoods(unpaid, 10);
  assert.equal(unpaidReturn.row.receivableReduction, 1000000);
  assert.equal(unpaidReturn.row.deductionAmount, 0);
  assert.equal(f.readTable("sales_order").find(row => row.order_no === unpaid.orderNo).arrears_amount, 0);
  assert.equal(f.readTable("order_payment").length, 0, "receivable reduction is not a collection");
  assert.equal(f.readTable("finance_transaction").length, 0);
  const partial = await order();
  await funds("receive", { accountId, amount: "2000", orderAllocations: [{ orderNo: partial.orderNo, amount: "2000" }] });
  const fs = require("node:fs");
  function fixtureSql(sql) {
    const db = new f.SQL.Database(fs.readFileSync(f.file));
    try { db.run(sql); fs.writeFileSync(f.file, Buffer.from(db.export())); } finally { db.close(); }
  }
  fixtureSql("CREATE TRIGGER test_return_failure BEFORE INSERT ON customer_fund_source WHEN NEW.source_kind='return_credit' BEGIN SELECT RAISE(ABORT,'TEST_FAIL_AFTER_STOCK'); END");
  const atomicTables = ["sales_order", "order_payment", "goods", "customer", "customer_return_account", "customer_fund_source", "customer_fund_movement",
    "customer_fund_operation", "return_order", "return_order_item", "business_no_counter", "audit_log", "dashboard_revision"];
  const atomicBefore = Object.fromEntries(atomicTables.map(table => [table, f.readTable(table)]));
  await assert.rejects(returnGoods(partial, 10), /TEST_FAIL_AFTER_STOCK/);
  for (const table of atomicTables) assert.deepEqual(f.readTable(table), atomicBefore[table], `${table} must roll back after the final source write fails`);
  fixtureSql("DROP TRIGGER test_return_failure");
  const partialReturn = await returnGoods(partial, 10);
  assert.equal(partialReturn.row.receivableReduction, 800000);
  assert.equal(partialReturn.row.deductionAmount, 200000);
  assert.equal(f.readTable("sales_order").find(row => row.order_no === partial.orderNo).arrears_amount, 0);
  assert.equal(f.readTable("customer_return_account").find(row => row.customer_id === customer.id).available_balance, 200000);
  assert.equal(f.readTable("customer_fund_source").filter(row => row.source_kind === "return_credit").reduce((sum, row) => sum + row.available_minor, 0), 200000);
  const draft = await funds("refund-draft", { amount: "2000", sourceKind: "return_credit", reason: "原单已付款退货", unsettledReason: "本次退还原单货款，其他订单另外收款" });
  await funds("refund-reserve", { refundId: draft.refundId });
  const next = await order();
  await assert.rejects(store.mutateOrderPaymentInDatabase({ orderNo: next.orderNo, returnDeduction: "1000", cashAmount: "0", collection: true, actor: "admin", actorId: 1 }), /余额|预占/);
  await funds("refund-pay", { refundId: draft.refundId, accountId });
  assert.equal(f.readTable("customer_return_account").find(row => row.customer_id === customer.id).available_balance, 0);
  assert.equal(f.readTable("sales_order").length, 3, "a scoped return must never delete unrelated orders");
  const entries = f.readTable("finance_transaction");
  assert.equal(entries.length, 2);
  assert.equal(entries.reduce((sum, row) => sum + (row.transaction_type === "income" ? row.amount : -row.amount), 0), 0);
  assert.equal(f.readTable("customer").find(row => row.id === customer.id).return_balance, 0);
  const paid = await order();
  await store.mutateOrderPaymentInDatabase({ orderNo: paid.orderNo, cashAmount: "10000", collection: true, actor: "admin", actorId: 1,
    method: "转账", paymentTenders: [{ method: "转账", amount: "10000", financeAccountId: accountId }] });
  assert.equal(f.readTable("customer_receipt").length, 2, "ordinary linked collections also have a receipt source");
  for (const quantity of [2, 3, 5]) await returnGoods(paid, quantity);
  const credits = () => f.readTable("customer_fund_source").filter(row => row.source_kind === "return_credit").reduce((total, row) => total + row.available_minor, 0);
  assert.equal(credits(), 1000000, "sequential returns equal one full return");
  await store.mutateOrderPaymentInDatabase({ orderNo: next.orderNo, returnDeduction: "4000", cashAmount: "0", collection: true, actor: "admin", actorId: 1 });
  assert.equal(credits(), 600000, "ordinary order settlement consumes source credit too");
  const { rejectsResignedBackup } = require("./fixtures/backup-integrity.cjs");
  const validBackup = (await store.queryBusinessBackupSnapshot()).snapshot;
  await store.queryBusinessBackupInfo(validBackup);
  await rejectsResignedBackup(store, validBackup, (_, tables) => {
    const returned = tables.return_order.find(row => JSON.parse(row.payload_json).fundsSettlement?.allocations.some(allocation => allocation.kind === 'cash'));
    const record = JSON.parse(returned.payload_json);
    record.fundsSettlement.allocations.find(allocation => allocation.kind === 'cash').kind = 'prepayment';
    returned.payload_json = JSON.stringify(record);
  }, /对应类别|来源类别/);
  await rejectsResignedBackup(store, (await store.queryBusinessBackupSnapshot()).snapshot, (_, tables) => {
    const use = tables.customer_fund_movement.find(row => row.movement_kind === "use" && row.target_type === "order_payment"
      && tables.customer_fund_source.find(source => source.id === row.source_id)?.source_kind === "return_credit");
    use.available_delta += 10000;
    tables.customer_fund_source.find(row => row.id === use.source_id).available_minor += 10000;
  }, /退货余额抵扣与来源净分配不守恒/);
  const returnedAgain = await returnGoods(next, 10);
  assert.equal(returnedAgain.row.receivableReduction, 600000);
  assert.equal(returnedAgain.row.deductionAmount, 400000);
  assert.equal(credits(), 1000000, "return-credit ancestry restores cash eligibility exactly once");
  const refundAgain = await funds("refund-draft", { amount: "10000", sourceKind: "return_credit", reason: "退货余额全部退还" });
  await funds("refund-reserve", { refundId: refundAgain.refundId });
  await funds("refund-pay", { refundId: refundAgain.refundId, accountId });
  assert.equal(credits(), 0);
  assert.equal(f.readTable("finance_transaction").length, 4);
  assert.equal(f.readTable("customer_return_account").find(row => row.customer_id === customer.id).available_balance, 0);
  const correctionOrder = await order();
  await funds("receive", { amount: "10000", accountId, orderAllocations: [{ orderNo: correctionOrder.orderNo, amount: "10000" }] });
  const correctionReturn = await returnGoods(correctionOrder, 5);
  const editedReturn = await action("desktop-return-save", { id: correctionReturn.row.id, returnNo: correctionReturn.returnNo, customer: customer.name,
    sourceOrderNo: correctionOrder.orderNo, items: [{ goodsId: goods.id, sourceOrderLineId: correctionOrder.items[0].lineId, size: "8", color: "NATURE", quantity: 3, unitPrice: "1000" }] });
  assert.equal(editedReturn.row.deductionAmount, 300000);
  assert.equal(credits(), 300000);
  const held = await funds("refund-draft", { amount: "1000", sourceKind: "return_credit", reason: "预占后更正保护" });
  await funds("refund-reserve", { refundId: held.refundId });
  const beforeFailure = f.readTable("customer_fund_movement");
  const heldPreflight = await store.queryReturnDeleteBlockReason({ id: editedReturn.row.id, returnNo: editedReturn.returnNo });
  assert.match(heldPreflight.reason, /预占|抵扣|退款/);
  await assert.rejects(action("desktop-return-delete", { id: editedReturn.row.id, returnNo: editedReturn.returnNo, reason: "错误录入" }), { code: "RETURN_FUNDS_SOURCE_USED" });
  assert.deepEqual(f.readTable("customer_fund_movement"), beforeFailure);
  await funds("refund-cancel", { refundId: held.refundId });
  assert.equal((await store.queryReturnDeleteBlockReason({ id: editedReturn.row.id, returnNo: editedReturn.returnNo })).reason, '');
  await action("desktop-return-delete", { id: editedReturn.row.id, returnNo: editedReturn.returnNo, reason: "错误录入" });
  assert.equal(credits(), 0);
  assert(f.readTable("return_order").find(row => row.id === editedReturn.row.id).deleted_at, "a corrected V2 return keeps its original document");
  await assert.rejects(action("desktop-return-delete", { id: editedReturn.row.id, returnNo: editedReturn.returnNo }), /已经撤销/);
  assert.equal(f.readTable("customer_return_account").find(row => row.customer_id === customer.id).available_balance, 0);
  await returnGoods(correctionOrder, 10);
  assert.equal(credits(), 1000000, "funds restored by correction are reusable exactly once");
  const beforePaymentOrder = await order();
  await funds("receive", { amount: "2000", accountId, orderAllocations: [{ orderNo: beforePaymentOrder.orderNo, amount: "2000" }] });
  await returnGoods(beforePaymentOrder, 3);
  const remainingAfterReturn = f.readTable("sales_order").find(row => row.order_no === beforePaymentOrder.orderNo);
  assert.equal(remainingAfterReturn.arrears_amount, 500000);
  await assert.rejects(store.mutateOrderPaymentInDatabase({ orderNo: beforePaymentOrder.orderNo, cashAmount: "8000", collection: true,
    actor: "admin", actorId: 1, paymentTenders: [{ method: "转账", amount: "8000", financeAccountId: accountId }] }), /超过|超出/);
  await store.mutateOrderPaymentInDatabase({ orderNo: beforePaymentOrder.orderNo, cashAmount: "5000", collection: true,
    actor: "admin", actorId: 1, paymentTenders: [{ method: "转账", amount: "5000", financeAccountId: accountId }] });
  const afterPaymentOrder = f.readTable("sales_order").find(row => row.order_no === beforePaymentOrder.orderNo);
  assert.equal(afterPaymentOrder.paid_amount, 700000);
  assert.equal(afterPaymentOrder.arrears_amount, 0);
  assert.equal(afterPaymentOrder.return_receivable_reduction, 300000);
  const ledger = await store.queryDatabaseList({ module: "returnAccountLedger", filters: { exactCustomer: customer.name, customerId: customer.id, currencyCode: "NGN" }, pageSize: 100 });
  assert(!ledger.rows.some(row => row.type === "历史期初退货余额"), "actual refunds must not be disguised as opening balances");
  assert.equal(ledger.rows.filter(row => row.type === "退货余额退款").length, 2);
  const backup = await store.queryBusinessBackupSnapshot();
  await store.queryBusinessBackupInfo(backup.snapshot);
  await rejectsResignedBackup(store, backup.snapshot, (_, tables) => {
    const returned = tables.return_order.find(row => row.deduction_amount > 0 && !row.deleted_at);
    const payment = tables.order_payment.find(row => row.order_no === returned.source_order_no && row.cash_amount > 0);
    const original = tables.customer_fund_source.find(row => row.source_kind === "return_credit");
    const fake = { ...original, id: "fabricated-history-credit", origin_type: "return_history_review", origin_id: `${returned.return_no}:${payment.id}:cash`,
      refundable: 0, amount_minor: 10000, available_minor: 10000, reserved_minor: 0 };
    tables.customer_fund_source.push(fake);
    const creation = tables.customer_fund_movement.find(row => row.movement_kind === "create" && row.source_id === original.id);
    tables.customer_fund_movement.push({ ...creation, id: Math.max(...tables.customer_fund_movement.map(row => row.id)) + 1,
      source_id: fake.id, available_delta: 10000, target_type: fake.origin_type, target_id: fake.origin_id });
  }, /待核对来源缺少对应的幂等创建凭证/);
  await rejectsResignedBackup(store, backup.snapshot, (_, tables) => {
    const returned=tables.return_order.find(row=>row.deduction_amount>0 && !row.deleted_at
      && JSON.parse(row.payload_json).fundsSettlement?.links.some(link=>!link.reviewRequired));
    assert(returned,'A valid posted return credit with a real payment source is required');
    const record=JSON.parse(returned.payload_json);
    record.fundsSettlement.links.find(link=>!link.reviewRequired).amountMinor+=100;
    returned.payload_json=JSON.stringify(record);
  }, /等额分配唯一覆盖/);
  const signed = snapshot => {
    const { checksum } = require("../src/store/business-backup");
    for (const module of Object.values(snapshot.modules)) module.checksum = checksum(module.tables);
    const { checksum: previous, ...content } = snapshot;
    snapshot.checksum = checksum(content);
    return snapshot;
  };
  const corrupted = structuredClone(backup.snapshot);
  corrupted.modules.business.tables.customer_fund_source[0].available_minor += 100;
  await assert.rejects(store.queryBusinessBackupInfo(signed(corrupted)), /来源余额与流水不守恒/);
  const wrongRefund = structuredClone(backup.snapshot);
  wrongRefund.modules.business.tables.customer_refund.find(row => row.status === "paid").amount_minor += 100;
  await assert.rejects(store.queryBusinessBackupInfo(signed(wrongRefund)), /退款.*不一致/);
  const oldFormat = structuredClone(backup.snapshot);
  oldFormat.modules.business.tables.sales_order[0].amount_format_version = 1;
  await assert.rejects(store.queryBusinessBackupInfo(signed(oldFormat)), /旧金额格式/);
  await store.importStateAndAiSnapshot(null, null, null, backup.snapshot);
  const restoredBackup = await store.queryBusinessBackupSnapshot();
  await store.queryBusinessBackupInfo(restoredBackup.snapshot);
  for (const table of ["sales_order", "order_payment", "return_order", "customer_receipt", "customer_fund_source", "customer_fund_movement", "customer_refund"]) {
    assert.deepEqual(restoredBackup.snapshot.modules.business.tables[table], backup.snapshot.modules.business.tables[table], `${table} V2 backup round trip`);
  }
  await assert.rejects(funds("receive", { accountId, amount: "100" }), { code: "CUSTOMER_FUNDS_LEDGER_CHANGED" });
  await finance("desktop-finance-link-toggle", { enabled: 0 });
  await action("desktop-customer-save", { name: "Unlinked Buyer", salesRep: "Rep", returnBalance: "0", commissionBalance: "0" });
  const unlinkedCustomer = f.readTable("customer").find(row => row.name === "Unlinked Buyer");
  const unlinkedOrder = async () => (await store.mutateDesktopOrderCreateInDatabase({ customer: unlinkedCustomer.name,
    items: [{ goodsId: goods.id, quantity: 10 }], actor: "admin" })).order;
  const returnUnlinked = (source, quantity) => action("desktop-return-save", { customer: unlinkedCustomer.name, sourceOrderNo: source.orderNo,
    items: [{ goodsId: goods.id, sourceOrderLineId: source.items[0].lineId, size: "8", color: "NATURE", quantity, unitPrice: "1000" }] });
  const unlinkedArrears = source => f.readTable("sales_order").find(row => row.order_no === source.orderNo).arrears_amount;
  const unlinkedBalance = () => f.readTable("customer_return_account").find(row => row.customer_id === unlinkedCustomer.id && row.currency_code === "NGN")?.available_balance || 0;
  const unpaidWithoutLink = await unlinkedOrder();
  const unpaidPreview = await store.queryDatabaseList({ module: "commissionReturnPreview", sourceOrderNo: unpaidWithoutLink.orderNo,
    items: [{ goodsId: goods.id, sourceOrderLineId: unpaidWithoutLink.items[0].lineId, quantity: 3 }] });
  assert.equal(unpaidPreview.receivableReduction, 300000);
  assert.equal(unpaidPreview.customerCreditAmount, 0);
  assert.equal(unpaidPreview.arrearsAfter, 700000);
  const paymentsBeforeUnpaidReturn = f.readTable("order_payment").length;
  const unpaidWithoutLinkReturn = await returnUnlinked(unpaidWithoutLink, 3);
  assert.equal(unpaidWithoutLinkReturn.row.receivableReduction, 300000);
  assert.equal(unpaidWithoutLinkReturn.row.deductionAmount, 0);
  assert.equal(unlinkedArrears(unpaidWithoutLink), 700000);
  assert.equal(unlinkedBalance(), 0, "never-collected goods cannot create a customer return credit");
  assert.equal(f.readTable("order_payment").length, paymentsBeforeUnpaidReturn, "an unpaid return never fabricates a collection");
  const zeroCollectedOrder = await unlinkedOrder();
  await store.mutateOrderPaymentInDatabase({ orderNo: zeroCollectedOrder.orderNo, cashAmount: "0", collection: true, actor: "admin", actorId: 1 });
  await assert.rejects(action("desktop-return-save", { customer: unlinkedCustomer.name, sourceOrderNo: zeroCollectedOrder.orderNo,
    refundDisposition: "offline", items: [{ goodsId: goods.id, sourceOrderLineId: zeroCollectedOrder.items[0].lineId, size: "8", color: "NATURE", quantity: 1, unitPrice: "1000" }] }),
  { code: "RETURN_REFUND_SOURCE_UNAVAILABLE" });
  const zeroCollectedReturn = await returnUnlinked(zeroCollectedOrder, 3);
  assert.equal(zeroCollectedReturn.row.receivableReduction, 300000);
  assert.equal(zeroCollectedReturn.row.deductionAmount, 0, "a zero-amount collection action does not become refundable cash");
  assert.equal(unlinkedArrears(zeroCollectedOrder), 700000);
  assert.equal(unlinkedBalance(), 0);
  const partiallyPaidWithoutLink = await unlinkedOrder();
  await store.mutateOrderPaymentInDatabase({ orderNo: partiallyPaidWithoutLink.orderNo, cashAmount: "2000", collection: true, actor: "admin", actorId: 1 });
  const firstUnlinkedReturn = await returnUnlinked(partiallyPaidWithoutLink, 4);
  assert.equal(firstUnlinkedReturn.row.receivableReduction, 400000);
  assert.equal(firstUnlinkedReturn.row.deductionAmount, 0);
  assert.equal(unlinkedArrears(partiallyPaidWithoutLink), 400000);
  assert.equal(unlinkedBalance(), 0, "a return below remaining receivables creates no credit");
  const finalUnlinkedReturn = await returnUnlinked(partiallyPaidWithoutLink, 6);
  assert.equal(finalUnlinkedReturn.row.receivableReduction, 400000);
  assert.equal(finalUnlinkedReturn.row.deductionAmount, 200000);
  assert.equal(unlinkedArrears(partiallyPaidWithoutLink), 0);
  assert.equal(unlinkedBalance(), 200000, "only the portion exceeding remaining receivables becomes return credit");
  const manuallyRefundedOrder = await unlinkedOrder();
  await store.mutateOrderPaymentInDatabase({ orderNo: manuallyRefundedOrder.orderNo, cashAmount: "10000", collection: true, actor: "admin", actorId: 1 });
  const balanceBeforeManualRefund = unlinkedBalance();
  const financeTransactionsBeforeManualRefund = f.readTable("finance_transaction").length;
  const firstManualReturn = await returnUnlinked(manuallyRefundedOrder, 2);
  assert.equal(firstManualReturn.row.returnAccountCreditAmount, 200000);
  const manualRefundPreview = await store.queryDatabaseList({ module: "commissionReturnPreview", sourceOrderNo: manuallyRefundedOrder.orderNo,
    refundDisposition: "offline", items: [{ goodsId: goods.id, sourceOrderLineId: manuallyRefundedOrder.items[0].lineId, quantity: 2 }] });
  assert.equal(manualRefundPreview.offlineRefundSupported, true);
  assert.equal(manualRefundPreview.cashRefundAmount, 200000);
  const manualRefund = await action("desktop-return-save", { customer: unlinkedCustomer.name, sourceOrderNo: manuallyRefundedOrder.orderNo,
    refundDisposition: "offline", refundAccountId: 0,
    items: [{ goodsId: goods.id, sourceOrderLineId: manuallyRefundedOrder.items[0].lineId, size: "8", color: "NATURE", quantity: 2, unitPrice: "1000" }] });
  assert.equal(manualRefund.row.offlineRefundAmount, 200000);
  assert.equal(manualRefund.row.offlineRefundRecordOnly, true);
  assert.ok(manualRefund.row.offlineRefundAt);
  assert.equal(manualRefund.row.returnAccountCreditAmount, 0);
  assert.equal(unlinkedBalance(), balanceBeforeManualRefund + 200000, "the offline refund is not credited a second time to the return account");
  assert.equal(f.readTable("finance_transaction").length, financeTransactionsBeforeManualRefund, "unlinked offline refund does not fabricate a finance-ledger transaction");
  assert.equal(f.readTable("customer_refund").some(row => row.voucher === manualRefund.row.returnNo), false, "unlinked offline refund does not fabricate a linked refund record");
  await assert.rejects(action("desktop-return-delete", { id: manualRefund.row.id, returnNo: manualRefund.row.returnNo, reason: "保护已实际线下退款" }),
    { code: "RETURN_FUNDS_SOURCE_USED" });
  await finance("desktop-finance-link-toggle", { enabled: 1 });
  const offlineOrder = await order();
  await store.mutateOrderPaymentInDatabase({ orderNo: offlineOrder.orderNo, cashAmount: "10000", collection: true, actor: "admin", actorId: 1,
    actorUsername: "admin", method: "转账", paymentTenders: [{ method: "转账", amount: "10000", financeAccountId: accountId }] });
  const returnBalanceBeforeOfflineRefund = f.readTable("customer_return_account").find(row => row.customer_id === customer.id && row.currency_code === "NGN")?.available_balance || 0;
  const offlineReturn = await action("desktop-return-save", { customer: customer.name, sourceOrderNo: offlineOrder.orderNo, salesRep: customer.sales_rep,
    refundDisposition: "offline", refundAccountId: accountId,
    items: [{ goodsId: goods.id, sourceOrderLineId: offlineOrder.items[0].lineId, size: "8", color: "NATURE", quantity: 2, unitPrice: "1000" }] });
  assert.equal(offlineReturn.row.receivableReduction, 0);
  assert.equal(offlineReturn.row.offlineRefundAmount, 200000);
  assert.equal(offlineReturn.row.returnAccountCreditAmount, 0);
  assert.match(offlineReturn.row.offlineRefundNo, /^RF-/);
  assert.equal(f.readTable("customer_return_account").find(row => row.customer_id === customer.id && row.currency_code === "NGN").available_balance,
    returnBalanceBeforeOfflineRefund, "offline cash refund does not leave a duplicate account credit");
  const offlineRefund = f.readTable("customer_refund").find(row => row.refund_no === offlineReturn.row.offlineRefundNo);
  assert.equal(offlineRefund.status, "paid");
  assert.equal(offlineRefund.amount_minor, 200000);
  const offlineTransaction = f.readTable("finance_transaction").find(row => row.id === offlineReturn.row.offlineRefundFinanceTransactionId);
  assert.equal(offlineTransaction.transaction_type, "expense");
  assert.equal(offlineTransaction.source_type, "customer_refund");
  assert.equal(offlineTransaction.amount, 200000);
  await assert.rejects(action("desktop-return-delete", { id: offlineReturn.row.id, returnNo: offlineReturn.row.returnNo, reason: "检查退款后删除保护" }),
    { code: "RETURN_FUNDS_SOURCE_USED" });
  console.log(`CUSTOMER_FUNDS_RETURN_PASS ${native ? "native" : "sqljs"}`);
  console.log(`Evidence: ${f.root}`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
