const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os"), Module = require("node:module");
const { spawnSync } = require("node:child_process");
const native = process.argv.includes("--native"), selected = process.argv.find(arg => arg.startsWith("--case="))?.slice(7);
if (native && !process.versions.electron) {
  const result = spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit", windowsHide: true });
  process.exit(result.status ?? 1);
}
if (!selected) {
  for (const name of ["legacy-import", "same-name-identity", "ready-recheck", "commission-currency"]) {
    const result = spawnSync(process.execPath, [__filename, `--case=${name}`, ...(native ? ["--native"] : [])], { env: process.env, stdio: "inherit", windowsHide: true });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  process.exit(0);
}
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-return-edge-"));
process.env.BUSINESS_MANAGER_USER_DATA = runRoot; process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load;
Module._load = function (name, parent, main) { return name === "electron" ? { app: { getPath: () => runRoot } } : oldLoad.call(this, name, parent, main); };
const store = require("../src/store"), { checksum } = require("../src/store/business-backup");
const evidence = { native, selected };
function sign(snapshot) {
  for (const module of Object.values(snapshot.modules)) { module.counts = Object.fromEntries(Object.entries(module.tables).map(([table, rows]) => [table, rows.length])); module.checksum = checksum(module.tables); }
  const { checksum: ignored, ...content } = snapshot; snapshot.checksum = checksum(content);
}
(async () => {
  let state = await store.loadState(); const oldState = structuredClone(state), goods = state.goods[0], customer = state.customers[0];
  const config = state.configs.find(row => row.code === "currency_code");
  const currency = async value => {
    try { await store.mutateActionInDatabase('desktop-system-record-save', { ...config, entity: 'configs', value }); }
    catch (error) {
      if (error.code !== 'BUSINESS_CURRENCY_LOCKED') throw error;
      require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(store.getSqliteStorePath(), value);
    }
  };
  await store.mutateActionInDatabase("desktop-goods-save", { ...goods, originalPrice: 1000, price: 1000, discount: 1, stock: 100 });
  const create = async () => (await store.mutateDesktopOrderCreateInDatabase({ customer: customer.name, salesRep: customer.salesRep, items: [{ goodsId: goods.id, quantity: 1 }] })).order;
  if (selected === "legacy-import") {
    await store.mutateActionInDatabase("desktop-return-save", { customer: customer.name, salesRep: customer.salesRep, priceOverrideReason: '核对无原单退货来源', items: [{ goodsId: goods.id, quantity: 1, unitPrice: 1000 }] });
    let backup = await store.queryBusinessBackupSnapshot();
    assert.equal(backup.snapshot.modules.business.tables.customer_return_account[0].available_balance, 1000);
    assert.equal((await store.queryBusinessBackupInfo()).hasNewCommissionBusiness, false);
    await store.importStateAndAiSnapshot(oldState);
    backup = await store.queryBusinessBackupSnapshot();
    assert.equal(backup.snapshot.data.returns.length, 0);
    assert.equal(backup.snapshot.data.customers[0].returnBalance, 0);
    assert.deepEqual(backup.snapshot.modules.business.tables.customer_return_account, []);
    assert.deepEqual(backup.snapshot.modules.business.tables.customer_return_account_state, []);
  } else if (selected === "commission-currency") {
    const accounts = async () => (await store.queryBusinessBackupSnapshot()).snapshot.modules.commission.tables.customer_commission_account;
    const initialNgn = (await accounts()).find(row => row.customer_id === customer.id && row.currency_code === "NGN").available_balance;
    assert.ok(initialNgn > 0);
    await currency("USD");
    assert.equal((await accounts()).find(row => row.customer_id === customer.id && row.currency_code === "USD").available_balance, 0, "switching currency cannot duplicate an existing wallet credit");
    const noRuleOrder = await create();
    assert.equal(Boolean(noRuleOrder.commissionRuleVersionId), false);
    const cc = (action, payload) => store.mutateCustomerCommissionInDatabase(action, { ...payload, actorUsername: "admin" });
    const rule = await cc("desktop-commission-rule-save", { name: "USD wallet", currencyCode: "USD", type: "order_tier", basis: "actual_payment", fulfillmentType: "wallet", tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 10 }] });
    const effectiveFrom = require("../src/shared/customer-commission").businessDate(new Date(), "Africa/Lagos");
    await cc("desktop-commission-rule-activate", { versionId: rule.versionId, effectiveFrom, reason: "isolated currency wallet" });
    await cc("desktop-commission-assignment-save", { versionId: rule.versionId, scopeType: "company", effectiveFrom, reason: "isolated currency wallet" });
    const award = await create();
    await store.mutateOrderPaymentInDatabase({ orderNo: award.orderNo, parts: { cashAmount: 1000 }, collection: true, method: "现金" });
    assert.equal((await accounts()).find(row => row.customer_id === customer.id && row.currency_code === "USD").available_balance, 100);
    await currency("NGN");
    const quoted = (await store.queryDatabaseDetail({ module: "orders", businessNo: noRuleOrder.orderNo })).row;
    assert.equal(quoted.customerCommissionBalance, 100, "old USD collection must display the USD wallet rather than the NGN company mirror");
    await store.mutateOrderPaymentInDatabase({ orderNo: noRuleOrder.orderNo, parts: { commissionDeduction: 51 }, collection: true, method: "现金" });
    const balances = await accounts();
    assert.equal(balances.find(row => row.customer_id === customer.id && row.currency_code === "USD").available_balance, 49);
    assert.equal(balances.find(row => row.customer_id === customer.id && row.currency_code === "NGN").available_balance, initialNgn);
    const ledger = (await store.queryBusinessBackupSnapshot()).snapshot.modules.commission.tables.customer_commission_ledger.filter(row => row.order_no === noRuleOrder.orderNo);
    assert.ok(ledger.length); assert.ok(ledger.every(row => row.currency_code === "USD"));
    assert.equal(ledger.reduce((sum, row) => sum + row.balance_delta, 0), -51);
  } else if (selected === "ready-recheck") {
    await store.mutateActionInDatabase("desktop-return-save", { customer: customer.name, salesRep: customer.salesRep, priceOverrideReason: '核对无原单退货来源', items: [{ goodsId: goods.id, quantity: 1, unitPrice: 1000 }] });
    const backup = await store.queryBusinessBackupSnapshot();
    const tables = backup.snapshot.modules.business.tables;
    tables.customer_return_account = tables.customer_return_account.filter(row => row.customer_id !== customer.id);
    const pending = tables.customer_return_account_state.find(row => row.customer_id === customer.id);
    pending.status = "review"; pending.issues_json = JSON.stringify([{ code: "CUSTOMER_IDENTITY_REVIEW" }]);
    sign(backup.snapshot);
    await store.importStateAndAiSnapshot(backup.snapshot.data, backup.snapshot.ai, null, backup.snapshot);
    const target = await create();
    await assert.rejects(store.mutateOrderPaymentInDatabase({ orderNo: target.orderNo, parts: { returnDeduction: 100 }, collection: true, method: "现金" }), { code: "RETURN_ACCOUNT_REVIEW_REQUIRED" });
    const repair = (action, payload) => store.mutateHistoryRepairInDatabase(action, { ...payload, historyRepairAuthorized: true, actor: "admin" });
    const preview = await repair("desktop-history-repair-preview", { issueKey: `return-currency:${customer.id}` });
    assert.equal(preview.canApply, true); assert.equal(preview.proposal.type, "return-evidence-resolution");
    const confirmed = await repair("desktop-history-repair-confirm", { previewId: preview.previewId, evidenceHash: preview.evidenceHash, confirmAmounts: true });
    assert.ok(fs.existsSync(confirmed.backupPath));
    await store.mutateOrderPaymentInDatabase({ orderNo: target.orderNo, parts: { returnDeduction: 100 }, collection: true, method: "现金" });
    const account = (await store.queryBusinessBackupSnapshot()).snapshot.modules.business.tables.customer_return_account.find(row => row.customer_id === customer.id);
    assert.equal(account.available_balance, 900);
  } else {
    await currency("USD");
    const paid = await create();
    await store.mutateOrderPaymentInDatabase({ orderNo: paid.orderNo, parts: { cashAmount: 1000 }, collection: true, method: "现金" });
    await store.mutateActionInDatabase("desktop-return-save", { sourceOrderNo: paid.orderNo, customer: customer.name, salesRep: customer.salesRep, items: paid.items });
    const consumed = await create();
    await store.mutateOrderPaymentInDatabase({ orderNo: consumed.orderNo, parts: { returnDeduction: 400 }, collection: true, method: "现金" });
    const target = await create();
    await currency("NGN");
    const backup = await store.queryBusinessBackupSnapshot();
    const aliasId = 999;
    const source = backup.snapshot.modules.business.tables.customer.find(row => row.id === customer.id);
    const alias = { ...JSON.parse(source.payload_json), id: aliasId, returnBalance: 700, returnOpeningCurrencyCode: "NGN", commissionBalance: 0 };
    backup.snapshot.modules.business.tables.customer.push({ ...source, id: aliasId, return_balance: 700, commission_balance: 0, payload_json: JSON.stringify(alias) });
    backup.snapshot.data.customers.push(alias);
    // Older snapshots can omit identity or retain a stale identity after a
    // relational repair. The authoritative FK must drive both reads and writes.
    for (const [orderNo, savedCustomerId] of [[target.orderNo, undefined], [consumed.orderNo, aliasId]]) {
      const sqlOrder = backup.snapshot.modules.business.tables.sales_order.find(row => row.order_no === orderNo);
      assert.equal(sqlOrder.customer_id, customer.id);
      const saved = JSON.parse(sqlOrder.payload_json);
      if (savedCustomerId === undefined) delete saved.customerId;
      else saved.customerId = savedCustomerId;
      sqlOrder.payload_json = JSON.stringify(saved);
      const presentation = backup.snapshot.data.orders.find(row => row.orderNo === orderNo);
      if (savedCustomerId === undefined) delete presentation.customerId;
      else presentation.customerId = savedCustomerId;
    }
    sign(backup.snapshot);
    await store.importStateAndAiSnapshot(backup.snapshot.data, backup.snapshot.ai, null, backup.snapshot);
    for (const orderNo of [target.orderNo, consumed.orderNo]) {
      const detail = await store.queryDatabaseDetail({ module: "orders", businessNo: orderNo });
      assert.equal(detail.row.customerId, customer.id);
      assert.equal(detail.row.customerReturnBalance, 600);
    }
    for (const [orderNo, module] of [[target.orderNo, "orderMoney"], [consumed.orderNo, "orderManage"]]) {
      const listed = await store.queryDatabaseList({ module, page: 1, pageSize: 100 });
      assert.equal(listed.rows.find(row => row.orderNo === orderNo).customerId, customer.id);
    }
    const before = (await store.queryBusinessBackupSnapshot()).snapshot.modules;
    await assert.rejects(store.mutateOrderPaymentInDatabase({ orderNo: target.orderNo, parts: { returnDeduction: 1000 }, collection: true, method: "现金" }), /退款余额|币种/);
    assert.deepEqual((await store.queryBusinessBackupSnapshot()).snapshot.modules, before);
    await store.mutateOrderPaymentInDatabase({ orderNo: target.orderNo, parts: { returnDeduction: 600 }, collection: true, method: "现金" });
    state = await store.loadState(); assert.equal(state.customers.find(row => row.id === aliasId).returnBalance, 700);
    await currency("NGN");
    const accounts = (await store.queryBusinessBackupSnapshot()).snapshot.modules.business.tables.customer_return_account;
    assert.equal(accounts.find(row => row.customer_id === customer.id && row.currency_code === "USD").available_balance, 0);
    assert.equal(accounts.find(row => row.customer_id === aliasId && row.currency_code === "NGN").available_balance, 700);
  }
  evidence.passed = true; console.log(`RETURN_ACCOUNT_EDGE_PASS ${selected} ${native ? "native" : "sqljs"}`);
})().catch(error => { evidence.passed = false; evidence.error = error.stack; console.error(error.stack); process.exitCode = 1; }).finally(() => {
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify(evidence, null, 2)); console.log(`Evidence: ${runRoot}`);
});
