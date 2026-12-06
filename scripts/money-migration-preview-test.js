const assert = require("node:assert/strict");
const { checksum } = require("../src/store/business-backup");
const { planMoneyMigration } = require("../src/store/money-migration");
const { minorToDecimal } = require("../src/shared/money");
const { normalizeRuleVersion, calculateCommission } = require("../src/shared/customer-commission");

function fixture() {
  const orders = [{ id: 1, currencyCode: "USD", orderAmount: 51, payableAmount: 51, paidAmount: 0, arrearsAmount: 51, quantity: 1,
    items: [{ goodsId: 1, unitPrice: 51, amount: 51, quantity: 1, customerCommissionRate: 0.1 }] },
  { id: 2, currencyCode: "NGN", orderAmount: 149, payableAmount: 149, paidAmount: 0, arrearsAmount: 149, quantity: 1, items: [] }];
  const tables = { system_config: [{ id: 1, code: "currency_code", value: "USD" }],
    sales_order: orders.map((order) => ({ id: order.id, commission_currency_code: order.currencyCode, order_amount: order.orderAmount, payable_amount: order.payableAmount, paid_amount: 0, arrears_amount: order.arrearsAmount, payload_json: JSON.stringify(order) })),
    sales_order_item: [{ id: 1, order_id: 1, goods_id: 1, unit_price: 51, amount: 51, quantity: 1, payload_json: JSON.stringify(orders[0].items[0]) }],
    sales_rep_salary_history: [{ id: 1, sales_rep_id: 1, base_salary: 120, payload_json: JSON.stringify({ baseSalary: 120 }) }]
  };
  const backup = { schemaVersion: 7, snapshot: { version: 1, data: { orders, configs: [{ code: "currency_code", value: "USD" }] }, modules: { business: { version: 1, tables } }, meta: {} } };
  return sign(backup);
}
function sign(backup) {
  for (const module of Object.values(backup.snapshot.modules)) { module.counts = Object.fromEntries(Object.entries(module.tables).map(([table, rows]) => [table, rows.length])); module.checksum = checksum(module.tables); }
  const { checksum: _previous, ...content } = backup.snapshot; backup.snapshot.checksum = checksum(content); return backup;
}
const original = fixture(), source = JSON.stringify(original);
const review = planMoneyMigration(original);
assert.equal(review.canConvert, false); assert.ok(review.issues.some((issue) => issue.table === "sales_rep_salary_history"));
assert.equal(planMoneyMigration(original, { confirmSingleCurrencyLegacy: true }).canConvert, false, "mixed currencies cannot be inferred from today's company currency");
const prepared = planMoneyMigration(original, { currencyResolutions: { "sales_rep_salary_history:1": "USD" } });
assert.equal(prepared.canConvert, true); assert.equal(prepared.runtimeActivationReady, false);
assert.equal(prepared.proposedBackup.schemaVersion, 10);
assert.equal(prepared.proposedBackup.snapshot.version, 4);
assert.equal(prepared.proposedBackup.snapshot.migration.targetDatabaseSchemaVersion, 19);
assert.equal(prepared.proposedBackup.snapshot.migration.state, "prepared-not-activatable");
const tables = prepared.proposedBackup.snapshot.modules.business.tables;
assert.equal(tables.sales_order[0].order_amount, 5100);
assert.equal(tables.sales_order[1].order_amount, 14900, "historical NGN is rescaled, never rounded to a new 100-naira amount");
assert.equal(minorToDecimal(tables.sales_order[0].order_amount,"USD"),"51.00");
assert.equal(tables.sales_order_item[0].quantity,1); assert.equal(tables.sales_order_item[0].goods_id,1);
assert.equal(prepared.proposedBackup.snapshot.data.orders[0].items[0].customerCommissionRate,0.1);
assert.equal(prepared.proposedBackup.snapshot.data.orders[0].items[0].amount,5100);
assert.equal(JSON.stringify(original),source,"preview must not mutate original data or checksum");
const tampered = fixture(); tampered.snapshot.modules.business.tables.sales_order[0].order_amount = 52;
assert.throws(()=>planMoneyMigration(tampered),{code:"MONEY_MIGRATION_CHECKSUM"});
const conflict = sign(tampered);
assert.ok(planMoneyMigration(conflict,{currencyResolutions:{"sales_rep_salary_history:1":"USD"}}).issues.some((issue)=>issue.code==="MONEY_SQL_SNAPSHOT_CONFLICT"));
const badPrecision = fixture(); const row = badPrecision.snapshot.modules.business.tables.sales_order[0]; row.order_amount=12.345;row.payload_json=JSON.stringify({...JSON.parse(row.payload_json),orderAmount:12.345}); sign(badPrecision);
assert.ok(planMoneyMigration(badPrecision).issues.some((issue)=>issue.code==="MONEY_VALUE_REVIEW_REQUIRED"));
const unknown = fixture(); unknown.snapshot.modules.business.tables.sales_order[0].commission_currency_code="ZZZ";sign(unknown);
assert.ok(planMoneyMigration(unknown).issues.some((issue)=>issue.code==="MONEY_CURRENCY_UNSUPPORTED"));
const sqlCurrencyConflict = fixture();
sqlCurrencyConflict.snapshot.modules.business.tables.sales_order[0].commission_currency_code = "NGN";
assert.ok(planMoneyMigration(sign(sqlCurrencyConflict)).issues.some(issue => issue.code === "MONEY_CURRENCY_CONFLICT"));
const presentationConflict = fixture(); presentationConflict.snapshot.data.orders[0].orderAmount = 999;
const rejectedPresentation = planMoneyMigration(sign(presentationConflict), { currencyResolutions: { "sales_rep_salary_history:1": "USD" } });
assert.equal(rejectedPresentation.canConvert, false); assert.equal(rejectedPresentation.proposedBackup, null);
assert.ok(rejectedPresentation.issues.some(issue => issue.code === "MONEY_PRESENTATION_SNAPSHOT_CONFLICT"));
const nestedConflict = fixture(); nestedConflict.snapshot.data.orders[0].items[0].unitPrice = 999;
assert.ok(planMoneyMigration(sign(nestedConflict)).issues.some(issue => issue.code === "MONEY_PRESENTATION_SNAPSHOT_CONFLICT" && issue.location.includes("items")));
for (const mutate of [
  backup => { backup.snapshot.data.orders[0].items[0].currencyCode = "XOF"; },
  backup => { backup.snapshot.data.orders[0].items[0].goodsId = 999; },
  backup => { delete backup.snapshot.data.orders; },
  backup => { const row = backup.snapshot.modules.business.tables.sales_order_item[0]; row.unit_price = 52; row.amount = 52;
    row.payload_json = JSON.stringify({ ...JSON.parse(row.payload_json), unitPrice: 52, amount: 52 }); }
]) {
  const backup = fixture(); mutate(backup);
  const result = planMoneyMigration(sign(backup), { currencyResolutions: { "sales_rep_salary_history:1": "USD" } });
  assert.equal(result.canConvert, false); assert.equal(result.proposedBackup, null);
}
const childCurrencyConflict = fixture();
childCurrencyConflict.snapshot.modules.business.tables.sales_order_item[0].payload_json = JSON.stringify({ ...original.snapshot.data.orders[0].items[0], currencyCode: "NGN" });
assert.ok(planMoneyMigration(sign(childCurrencyConflict)).issues.some(issue => issue.code === "MONEY_CURRENCY_PARENT_CONFLICT"));
const withRules = fixture();
const rule = normalizeRuleVersion({ id: 7, currencyCode: "USD", type: "monthly_tier", effectiveFrom: "2026-11-01", status: "scheduled",
  tiers: [{ minAmount: 0, maxAmount: 100, rate: 0.1 }, { minAmount: 100, rate: 0.2 }] });
withRules.snapshot.modules.business.tables.commission_rule_version = [{ id: 7, currency_code: "USD", money_step: 1,
  snapshot_json: JSON.stringify(rule), payload_json: JSON.stringify(rule) }];
withRules.snapshot.modules.business.tables.order_payment_item_allocation = [{ id: 7, order_id: 1, payment_amount: 51, commission_base: 51,
  commission_calculation_json: JSON.stringify({ amount: 5, baseAmount: 51, rawNumerator: "510000000", rawDenominator: "100000000", quantity: 1 }) }];
const preparedRules = planMoneyMigration(sign(withRules), { currencyResolutions: { "sales_rep_salary_history:1": "USD" } });
assert.equal(preparedRules.canConvert, true, JSON.stringify(preparedRules.issues));
const ruleRow = preparedRules.proposedBackup.snapshot.modules.business.tables.commission_rule_version[0];
const migratedRule = JSON.parse(ruleRow.snapshot_json);
assert.equal(ruleRow.money_step, 100); assert.equal(migratedRule.moneyStep, 100);
assert.equal(migratedRule.tiers[0].maxAmount, 10000);
assert.equal(migratedRule.effectiveFrom, "2026-11-01"); assert.equal(migratedRule.status, "scheduled");
assert.equal(calculateCommission(migratedRule, { baseAmount: 5100 }).amount, calculateCommission(rule, { baseAmount: 51 }).amount * 100);
const calculation = JSON.parse(preparedRules.proposedBackup.snapshot.modules.business.tables.order_payment_item_allocation[0].commission_calculation_json);
assert.equal(calculation.baseAmount, 5100); assert.equal(calculation.amount, 500);
assert.equal(calculation.rawNumerator, "51000000000"); assert.equal(calculation.rawDenominator, "100000000"); assert.equal(calculation.quantity, 1);
const mixedSalary = fixture();
const rep = { id: 1, baseSalary: 200, salaryHistory: [{ effectivePeriod: "2026-01", baseSalary: 120 }, { effectivePeriod: "2026-02", baseSalary: 200 }] };
mixedSalary.snapshot.data.salesReps = [rep];
mixedSalary.snapshot.modules.business.tables.sales_representative = [{ id: 1, base_salary: 200, payload_json: JSON.stringify(rep) }];
mixedSalary.snapshot.modules.business.tables.sales_rep_salary_history = rep.salaryHistory.map((salary, index) => ({ id: index + 1, sales_rep_id: 1,
  effective_period: salary.effectivePeriod, base_salary: salary.baseSalary, payload_json: JSON.stringify(salary) }));
const salaryPlan = planMoneyMigration(sign(mixedSalary), { currencyResolutions: { "sales_rep_salary_history:1": "XOF", "sales_rep_salary_history:2": "USD" } });
assert.equal(salaryPlan.canConvert, true, JSON.stringify(salaryPlan.issues));
assert.deepEqual(salaryPlan.proposedBackup.snapshot.data.salesReps[0].salaryHistory.map(salary => [salary.currencyCode, salary.baseSalary]), [["XOF", 120], ["USD", 20000]]);
const sqlSalary = JSON.parse(salaryPlan.proposedBackup.snapshot.modules.business.tables.sales_representative[0].payload_json).salaryHistory;
assert.deepEqual(sqlSalary, salaryPlan.proposedBackup.snapshot.data.salesReps[0].salaryHistory);
const doubleTable = fixture(); doubleTable.snapshot.modules.duplicate = { version: 1, tables: { sales_order: [] } };
assert.throws(() => planMoneyMigration(sign(doubleTable)), { code: "MONEY_MIGRATION_DUPLICATE_TABLE" });
const rawCommission = fixture();
rawCommission.snapshot.modules.business.tables.order_payment_item_allocation = [{ id: 1, order_id: 1,
  commission_amount: 1.234567, commission_earned: 1, payload_json: JSON.stringify({ commissionAmount: 1.234567, commissionEarned: 1 }) }];
const rawPlan = planMoneyMigration(sign(rawCommission), { currencyResolutions: { "sales_rep_salary_history:1": "USD" } });
assert.equal(rawPlan.canConvert, true, "an unposted historical calculation must not be rejected as an over-precision cash amount: " + JSON.stringify(rawPlan.issues));
const rawTarget = rawPlan.proposedBackup.snapshot.modules.business.tables.order_payment_item_allocation[0];
assert.deepEqual(JSON.parse(rawTarget.commission_amount), { encoding: "exact-ratio", numerator: "1234567", denominator: "10000" });
assert.deepEqual(JSON.parse(rawTarget.payload_json).commissionAmount, JSON.parse(rawTarget.commission_amount));
assert.equal(rawTarget.commission_earned, 100, "the historical posted commission is only rescaled");
assert.equal(rawCommission.snapshot.modules.business.tables.order_payment_item_allocation[0].commission_amount, 1.234567);
for (const bad of [true, "  ", 9007199254740992, "1e3", "9".repeat(129)]) {
  const candidate = structuredClone(withRules);
  candidate.snapshot.modules.business.tables.order_payment_item_allocation[0].commission_calculation_json = JSON.stringify({ rawNumerator: bad, rawDenominator: "100000000" });
  const rejected = planMoneyMigration(sign(candidate), { currencyResolutions: { "sales_rep_salary_history:1": "USD" } });
  assert.equal(rejected.canConvert, false, "invalid raw numerator must require review: " + String(bad));
  assert.ok(rejected.issues.some(issue => issue.code === "MONEY_RATIONAL_REVIEW_REQUIRED"));
}
for (const bad of [0, -1, true, " ", "0", "-1", 1.5]) {
  const candidate = structuredClone(withRules);
  candidate.snapshot.modules.business.tables.order_payment_item_allocation[0].commission_calculation_json = JSON.stringify({ rawNumerator: "1000", rawDenominator: bad });
  assert.equal(planMoneyMigration(sign(candidate), { currencyResolutions: { "sales_rep_salary_history:1": "USD" } }).canConvert, false);
}
console.log("MONEY_MIGRATION_PREVIEW_PASS (checksums, explicit currencies, exact rescaling, immutable source, conflict/precision rejection; activation intentionally unavailable)");
