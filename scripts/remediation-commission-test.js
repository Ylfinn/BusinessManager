const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), Module = require("node:module");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, ".."), native = process.argv.includes("--native"), recoveryCase = process.argv.includes("--recovery");
const closedPeriodCase = process.argv.includes("--closed-period"), OriginalDate = Date;
if (closedPeriodCase) {
  const initialClock = OriginalDate.parse("2026-06-15T12:00:00.000Z");
  global.Date = class extends OriginalDate { constructor(...args) { super(...(args.length ? args : [initialClock])); } static now() { return initialClock; } };
}
if (native && !process.versions.electron) {
  const result = spawnSync(require("../vendor/test-runner/node_modules/electron"), [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit", windowsHide: true });
  process.exit(result.status ?? 1);
}
const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "business-manager-remediation-commission-"));
process.env.BUSINESS_MANAGER_USER_DATA = runRoot; process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = "1";
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = native ? "0" : "1";
const oldLoad = Module._load; Module._load = function (name, parent, main) { if (name === "electron") return { app: { getPath: () => runRoot } }; return oldLoad.call(this, name, parent, main); };
const store = require("../src/store"), { businessPeriod } = require("../src/shared/customer-commission");
const tx = (action, payload) => store.mutateActionInDatabase(action, { actor: "admin", actorUsername: "admin", ...payload });
const cc = (action, payload) => store.mutateCustomerCommissionInDatabase(action, { actor: "admin", actorUsername: "admin", ...payload });
const results = [];
async function main() {
  await store.loadState(); await tx("desktop-onboarding-start", { mode: "new" });
  let state = await store.loadState();
  const currency = state.configs.find((row) => row.code === "currency_code");
  await tx("desktop-system-record-save", { ...currency, entity: "configs", value: "USD" });
  const selected = await cc("desktop-commission-preset-apply", { mode: "monthly_tier", currencyCode: "USD", businessTimeZone: "Asia/Shanghai" });
  const confirmed = await cc("desktop-commission-setup-confirm", { versionId: selected.versionId, confirmed: true, draft: { versionId: selected.versionId, rule: { ...selected.version, tiers: [{ minAmount: 0, maxAmount: null, ratePercent: 10 }] } } });
  await tx("desktop-sales-rep-save", { name: "Test Rep", commissionRate: 0.05 });
  await tx("desktop-customer-save", { name: "Test Customer", salesRep: "Test Rep" });
  const category = await tx("desktop-goods-category-save", { name: "Test category", code: "fixture", parentId: 0 });
  await tx("desktop-goods-save", { name: "Test goods", categoryId: category.row.id, size: "10", color: "NATURE", stock: 100, originalPrice: 1000, discount: 1, customerCommissionRate: 0 });
  state = await store.loadState();
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: "Test Customer", salesRep: "Test Rep", items: [{ goodsId: state.goods[0].id, quantity: 1 }] })).order;
  assert.equal(order.commissionRuleVersionId, confirmed.versionId); assert.equal(order.currencyCode, "USD");
  const paid = await store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, parts: { cashAmount: 1000 }, method: "现金", collection: true });
  assert.equal(paid.paymentRecord.commissionEarned, 100);
  results.push({ id: "FIN-01", passed: true, commission: 100, currency: "USD" });
  const account = (await store.mutateFinanceInDatabase("desktop-finance-account-save", { name: "Fixture cash", accountType: "cash", currency: "USD", openingBalance: 10000, openingDate: closedPeriodCase ? "2026-06-01" : "2026-01-01" })).account;
  const period = businessPeriod(new Date(), "Asia/Shanghai");
  if (recoveryCase) await cc("desktop-commission-adjustment-save", { customerId: state.customers[0].id, period, currencyCode: "USD", amount: -80, reason: "Fixture recovery balance", businessTimeZone: "Asia/Shanghai" });
  await cc("desktop-commission-period-generate", { period, businessTimeZone: "Asia/Shanghai", testNow: "2099-01-01T00:00:00Z" });
  await cc("desktop-commission-period-review", { period, reason: "Fixture review" });
  let payable = (await store.queryDatabaseList({ module: "commissionPayables", filters: { period } })).rows[0];
  const settlement = await cc("desktop-commission-payable-settle", { payableId: payable.id, settlementType: "offline_paid", paymentChannel: "finance_account", financeAccountId: account.id, reason: "Fixture payment" });
  assert.ok(settlement.settlementLedgerId); assert.ok(settlement.financeTransaction.id);
  assert.equal(settlement.amount,recoveryCase?20:100);
  assert.equal(settlement.recoveryOffset,recoveryCase?80:0);
  const snapshot = async () => (await store.queryBusinessBackupSnapshot()).snapshot.modules;
  if (closedPeriodCase) {
    const modules = await snapshot();
    const paidRow = modules.finance.tables.finance_transaction.find((row)=>row.id===settlement.financeTransaction.id);
    const financePeriod = paidRow.occurred_date.slice(0,7), [year,month]=financePeriod.split('-').map(Number);
    const future=OriginalDate.UTC(year,month,2,12);
    global.Date=class extends OriginalDate{constructor(...args){super(...(args.length?args:[future]));}static now(){return future;}};
    const preview=await store.queryDatabaseList({module:'financePeriodDetail',filters:{periodType:'month',periodKey:financePeriod}});
    await store.mutateFinanceInDatabase('desktop-finance-period-close-month',{financePeriodCloseAuthorized:true,financeRoleId:0,allowedAccountIds:null,periodKey:financePeriod,accounts:preview.rows.map((row)=>({accountId:row.accountId,actualBalance:row.systemBalance,reason:''}))});
    const closed=await snapshot();
    const p=(await store.queryDatabaseList({module:'commissionPayables',filters:{period}})).rows[0];
    await assert.rejects(cc('desktop-commission-payment-reverse',{payableId:p.id,payableRevision:p.revision,settlementLedgerId:settlement.settlementLedgerId,reason:'Must reopen original period'}),/已经月结|重新打开/);
    assert.deepEqual(await snapshot(),closed,'closed original finance period blocks the entire linked reversal');
    await store.mutateFinanceInDatabase('desktop-finance-period-reopen-month',{financePeriodCloseAuthorized:true,financeRoleId:0,allowedAccountIds:null,periodKey:financePeriod,reason:'Authorized fixture reopen'});
  }
  const before = await snapshot();
  await assert.rejects(store.mutateFinanceInDatabase("desktop-finance-transaction-reverse", { transactionId: settlement.financeTransaction.id, note: "Must use linked reversal" }), { code: "COMMISSION_LINKED_REVERSAL_REQUIRED" });
  assert.deepEqual(await snapshot(), before);
  payable = (await store.queryDatabaseList({ module: "commissionPayables", filters: { period } })).rows[0];
  const request = { payableId: payable.id, payableRevision: payable.revision, settlementLedgerId: settlement.settlementLedgerId, reason: "Mistaken payment registration" };
  await assert.rejects(cc("desktop-commission-payment-reverse", { ...request, payableRevision: payable.revision - 1 }), { code: "REVISION_CONFLICT" });
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(cc("desktop-commission-payment-reverse", { ...request, financeRoleId: 999, allowedAccountIds: [] }));
  assert.deepEqual(await snapshot(), before, "account denial rolls back payable and ledger too");
  const reversal = await cc("desktop-commission-payment-reverse", request);
  assert.ok(reversal.financeTransaction.id);
  const after = await snapshot();
  const p = after.commission.tables.customer_commission_payable.find((row) => row.id === payable.id);
  assert.equal(p.status, "draft"); assert.equal(p.offline_paid, 0);
  const recovery = after.commission.tables.customer_commission_account.find((row)=>row.customer_id===state.customers[0].id&&row.currency_code==="USD");
  assert.equal(recovery.recovery_balance,recoveryCase?80:0);
  const ledger = after.commission.tables.customer_commission_ledger.filter((row) => row.event_type === "settlement");
  assert.equal(ledger.reduce((total, row) => total + row.offline_amount, 0), 0);
  assert.equal(after.finance.tables.finance_transaction.find((row) => row.id === settlement.financeTransaction.id).status, "reversed");
  assert.equal((await cc("desktop-commission-payment-reverse", request)).alreadyReversed, true);
  assert.deepEqual(await snapshot(), after, "duplicate reversal has no financial side effects");
  await cc("desktop-commission-period-generate", { period, businessTimeZone: "Asia/Shanghai", testNow: "2099-01-01T00:00:00Z", reopenReviewed: true, reason: "Recalculate restored unpaid payable" });
  await cc("desktop-commission-period-review", { period, reason: "Review restored payable" });
  const next = await cc("desktop-commission-payable-settle", { payableId: payable.id, settlementType: "offline_paid", paymentChannel: "finance_account", financeAccountId: account.id, reason: "Correct replacement payment" });
  assert.notEqual(next.settlementLedgerId, settlement.settlementLedgerId);
  assert.notEqual(next.financeTransaction.id, settlement.financeTransaction.id);
  results.push({ id: "FIN-03", passed: true, originalPaymentId: settlement.settlementLedgerId, reversalId: reversal.financeTransaction.id, replacementPaymentId: next.settlementLedgerId });
  assert.equal((await store.databaseHealthCheck()).ok, true);
  console.log(`REMEDIATION_COMMISSION_PASS ${native ? "native" : "sqljs"} recovery=${recoveryCase}`);
}
main().catch((error) => { results.push({ passed: false, error: error.stack }); console.error(error.stack); process.exitCode = 1; }).finally(() => {
  global.Date = OriginalDate;
  fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ native, results }, null, 2)); console.log(`Evidence: ${runRoot}`);
});
