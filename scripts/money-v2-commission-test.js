const assert = require("node:assert/strict");
const { decimalToMinor, minorToDecimal, moneyContext, setActiveCurrency } = require("../src/shared/money");
const { normalizeRuleVersion, calculateCommission, calculateMonthlyDelta, allocateFulfillment, snapshotRuleVersion, simulateRuleBoundaries } = require("../src/shared/customer-commission");
const { splitMoneyAmount, cumulativeProration } = require("../src/shared/commission-allocation");
const { cumulativeReturnTarget } = require("../src/shared/commission-return");
const v2 = (input, options = {}) => normalizeRuleVersion({ currencyCode: "USD", amountFormatVersion: 2, ...input }, { amountFormatVersion: 2, ...options });
const amount = value => decimalToMinor(value, "USD");
const product = v2({ type: "product_rate" });
for (const company of ["NGN", "USD", "XOF"]) {
  setActiveCurrency(company);
  const result = calculateCommission(product, { lines: [{ amount: amount("12.34"), quantity: 1, customerCommissionRate: 0.1 }] });
  assert.equal(minorToDecimal(result.amount, "USD"), "1.23");
  assert.equal(result.amountFormatVersion, 2);
}
assert.equal(calculateCommission(v2({ type: "disabled" }), { baseAmount: amount("12.34") }).amount, 0);
const tiers = [{ minAmount: 0, maxAmount: amount("10.00"), rate: 0.1 }, { minAmount: amount("10.00"), rate: 0.2 }];
const volume = v2({ type: "monthly_tier", tiers });
const progressive = v2({ type: "monthly_tier", tiers, tierAlgorithm: "progressive" });
assert.equal(calculateCommission(volume, { baseAmount: amount("12.34") }).amount, amount("2.47"));
assert.equal(calculateCommission(progressive, { baseAmount: amount("12.34") }).amount, amount("1.47"));
const delta = calculateMonthlyDelta(volume, { previousBase: amount("9.99"), nextBase: amount("10.01") });
assert.equal(delta.amount, amount("1.00"));
assert.equal(delta.previousBase, 999); assert.equal(delta.nextBase, 1001);
assert.equal(calculateMonthlyDelta(volume, { previousBase: 1001, nextBase: 999 }).amount, -100);
assert.ok(simulateRuleBoundaries(volume).some(point => point.baseAmount === 999));
assert.throws(() => v2({ type: "order_tier", tiers: [{ minAmount: 0, maxAmount: 1000 }, { minAmount: 1001 }] }), /连续/);
assert.throws(() => v2({ type: "order_tier", tiers: [{ minAmount: 0, maxAmount: 1000 }, { minAmount: 999 }] }), /重叠/);
for (const fulfillmentType of ["monthly", "instant_deduction", "wallet", "mixed"]) {
  const rule = v2({ type: "custom", fulfillmentType, deductionPercent: 50, components: [
    { type: "percentage", rate: 0.1 }, { type: "per_order", amount: 5 }, { type: "per_unit", amount: 3 },
    { type: "bonus", threshold: 1200, amount: 7 }, { type: "minimum", amount: 0 }, { type: "cap", amount: 140 }
  ] });
  const calculated = calculateCommission(rule, { baseAmount: 1234, quantity: 2 });
  assert.equal(calculated.amount, 140);
  const paid = allocateFulfillment(calculated.amount, rule, { remainingReceivable: 55 });
  assert.equal(paid.deduction + paid.wallet + paid.deferred, 140);
  assert.equal(paid.deduction, ["instant_deduction", "mixed"].includes(fulfillmentType) ? 55 : 0);
  assert.equal(snapshotRuleVersion(rule).amountFormatVersion, 2);
}
for (const [base, expected] of [[4900, 0], [5000, 10000], [14900, 10000], [15000, 20000]]) {
  const rule = v2({ currencyCode: "NGN", type: "custom", components: [{ type: "percentage", rate: 1 }] });
  assert.equal(calculateCommission(rule, { baseAmount: base }).amount, expected);
}
// Migration scales the old rounding quantum too, so historical USD 1 stays
// USD 1 instead of becoming USD 1.23 when the ledger stores cents.
const historical = v2({ type: "product_rate" }, { preserveLegacyRounding: true });
assert.equal(calculateCommission(historical, { lines: [{ amount: 1234, quantity: 1, customerCommissionRate: 0.1 }] }).amount, 100);
assert.equal(historical.moneyStep, 100);
assert.equal(snapshotRuleVersion(historical).roundingPolicy, "legacy-major");
assert.throws(() => normalizeRuleVersion(product), { code: "COMMISSION_MONEY_FORMAT_MISMATCH" });
assert.throws(() => v2({ currencyCode: "NGN", moneyStep: 1 }), { code: "COMMISSION_MONEY_FORMAT_MISMATCH" });
assert.throws(() => v2({ roundingPolicy: "legacy-major" }), { code: "COMMISSION_MONEY_FORMAT_MISMATCH" });
assert.throws(() => v2({ currencyCode: "UNKNOWN" }), /币种/);
assert.throws(() => calculateCommission(product, { lines: [{ amount: Number.MAX_SAFE_INTEGER, quantity: 1 }, { amount: 1, quantity: 1 }] }), /安全/);
assert.deepEqual(splitMoneyAmount(123, [1n, 1n, 1n, 1n], product), [31, 31, 31, 30]);
assert.deepEqual(splitMoneyAmount(14900, [1, 1, 1], moneyContext("NGN")), [4967, 4967, 4966]);
assert.equal(cumulativeProration(123, 1, 3, product), 41);
assert.equal(cumulativeProration(14900, 3, 3, moneyContext("NGN")), 14900, "full reversal retains historical off-step amount");
assert.equal(cumulativeProration(5100, 99, 100, moneyContext("NGN")), 5049, "partial return cannot exceed its source allocation");
assert.equal(cumulativeProration(5100, 100, 100, moneyContext("NGN")), 5100);
assert.equal(cumulativeProration(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER, historical), Number.MAX_SAFE_INTEGER);
for (const contract of [product, historical, moneyContext("NGN")]) {
  let previous = 0;
  for (let quantity = 0; quantity <= 100; quantity++) {
    const target = cumulativeProration(5100, quantity, 100, contract);
    assert.ok(target >= previous && target <= 5100 && Number.isSafeInteger(target));
    previous = target;
  }
  assert.equal(previous, 5100);
}
const returned = cumulativeReturnTarget({ earned: 123, sourceQuantity: 3, instantDeduction: 60, walletCredit: 63, deferred: 0, recoveryApplied: 0, eligibleBase: 1234 }, 3, product);
assert.equal(returned.earned, 123); assert.equal(returned.instantDeduction + returned.walletCredit, 123); assert.equal(returned.eligibleBase, 1234);
console.log("MONEY_V2_COMMISSION_PASS (existing engine; versioned rounding, tiers, components, fulfillment, allocations and return conservation)");
